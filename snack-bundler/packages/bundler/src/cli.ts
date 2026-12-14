import fs from 'node:fs';
import path from 'node:path';

import {
  buildHandle,
  findVersion,
  parseRequest,
  resolveDependencies,
} from '@snack-bundler/shared';

import { bundlePackage } from './bundler/bundlePackage.js';
import { DirectNpmClient } from './vfs/npmResolver.js';

type CliArgs = {
  spec: string;
  platforms?: string;
  sdkVersion?: string;
  outDir?: string;
  summaryFile?: string;
};

function parseCliArgs(argv: string[]): CliArgs {
  const positionals: string[] = [];
  let platforms: string | undefined;
  let sdkVersion: string | undefined;
  let outDir: string | undefined;
  let summaryFile: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--platforms' && argv[i + 1]) {
      platforms = argv[++i];
    } else if (arg === '--sdk-version' && argv[i + 1]) {
      sdkVersion = argv[++i];
    } else if (arg === '--out-dir' && argv[i + 1]) {
      outDir = argv[++i];
    } else if (arg === '--summary-file' && argv[i + 1]) {
      summaryFile = argv[++i];
    } else if (!arg.startsWith('--')) {
      positionals.push(arg);
    }
  }

  const spec = positionals[0];
  if (!spec) {
    console.error(
      'Usage: pnpm bundle <package[@version]> [--platforms ios,android,web] [--sdk-version 58.0.0] [--out-dir ./out] [--summary-file summary.md]',
    );
    process.exit(1);
  }

  // Backward-compatible second positional argument for platforms
  if (!platforms && positionals[1]) {
    platforms = positionals[1];
  }

  return { spec, platforms, sdkVersion, outDir, summaryFile };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));

  // If `spec` already contains a query string (like `pkg@1.0.0?platforms=ios`), preserve it
  const hasQuery = args.spec.includes('?');
  const baseSpec = hasQuery ? args.spec.slice(0, args.spec.indexOf('?')) : args.spec;
  const query = new URLSearchParams(hasQuery ? args.spec.slice(args.spec.indexOf('?') + 1) : '');
  if (args.platforms) query.set('platforms', args.platforms);
  if (args.sdkVersion) query.set('sdkVersion', args.sdkVersion);

  const queryStr = query.toString();
  const rawUrl = `/${baseSpec.replace(/^\/+/, '')}${queryStr ? `?${queryStr}` : ''}`;
  const req = parseRequest(rawUrl);
  const client = new DirectNpmClient();

  const start = performance.now();
  const meta = await client.fetchMetadata(req.qualified);
  const { version, isLatest } = findVersion(req.qualified, meta, req.tag);
  const { pkg, dependencies, hash } = resolveDependencies(meta, version, isLatest, req.deep);
  const fullName = req.deep ? `${pkg.name}/${req.deep}` : pkg.name;
  const handle = buildHandle(fullName, hash);

  const result = await bundlePackage({
    pkg,
    deep: req.deep,
    platforms: req.platforms,
    externalDependencies: dependencies,
    assetBaseUrl: `https://snack-bundler.local/cdn/${encodeURIComponent(handle)}`,
    sdkVersion: req.sdkVersion,
    client,
  });

  if (args.outDir) {
    const outRoot = path.resolve(args.outDir);
    for (const [platform, files] of Object.entries(result.files)) {
      for (const [relPath, bytes] of Object.entries(files)) {
        const dest = path.join(outRoot, platform, relPath);
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        await fs.promises.writeFile(dest, bytes);
      }
    }
  }

  const totalMs = Math.round(performance.now() - start);
  const platformReports = Object.fromEntries(
    Object.entries(result.files).map(([platform, files]) => [
      platform,
      Object.fromEntries(
        Object.entries(files).map(([file, bytes]) => {
          if (file !== 'bundle.js') return [file, { size: bytes.byteLength }];
          const code = new TextDecoder().decode(bytes);
          const externals = Array.from(
            new Set(Array.from(code.matchAll(/require\("([^"]+)"\)/g)).map((m) => m[1]!)),
          ).sort();
          return [file, { size: bytes.byteLength, externals }];
        }),
      ),
    ]),
  );

  const report = {
    name: fullName,
    version,
    handle,
    peerDependencies: dependencies,
    timings: { ...result.timings, totalMs },
    platforms: platformReports,
  };

  console.log(JSON.stringify(report, null, 2));

  if (args.summaryFile) {
    const lines: string[] = [
      `## Snack Bundler: \`${fullName}@${version}\``,
      '',
      `- **Handle:** \`${handle}\``,
      `- **Timings:** resolve \`${result.timings.resolveMs} ms\` · bundle \`${result.timings.bundleMs} ms\` · total \`${totalMs} ms\``,
      `- **Peer Dependencies:** ${
        Object.keys(dependencies).length
          ? Object.entries(dependencies)
              .map(([k, v]) => `\`${k}${v ? `@${v}` : ''}\``)
              .join(', ')
          : '_none_'
      }`,
      '',
      '| Platform | `bundle.js` | Assets | Externals |',
      '| :--- | ---: | ---: | :--- |',
    ];

    for (const [platform, files] of Object.entries(platformReports)) {
      const bundle = files['bundle.js'] as { size: number; externals?: string[] } | undefined;
      const assetCount = Object.keys(files).filter((f) => f !== 'bundle.js').length;
      const externalsStr = bundle?.externals?.length
        ? bundle.externals.map((e) => `\`${e}\``).join(', ')
        : '_none_';
      lines.push(
        `| \`${platform}\` | ${formatBytes(bundle?.size ?? 0)} | ${assetCount} | ${externalsStr} |`,
      );
    }

    await fs.promises.appendFile(args.summaryFile, `${lines.join('\n')}\n`, 'utf8');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
