import { afterAll, beforeAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Artifact } from '../../../../shared/artifacts';
import { PackageTooLargeError } from '../../../../shared/errors';
import { type BuildJob, maxOutputFiles, MiB } from '../../../../shared/protocol';
import checkOutputSize from '../checkOutputSize';

const name = '@expo-google-fonts/noto-serif-sc';
let root: string;

beforeAll(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'font-package-'));
});

afterAll(async () => {
  await fs.promises.rm(root, { recursive: true });
});

it('names the import path of one font, the useFonts path and the version when single fonts fit', async () => {
  const directory = await writePackage({
    'index.js': rootIndex(['200ExtraLight', '400Regular']),
    'useFonts.js': 'export function useFonts() {}',
    '200ExtraLight/index.js': folderIndex('200ExtraLight'),
    '400Regular/index.js': folderIndex('400Regular'),
  });
  const failure = await check({ directory }).catch((e) => e);
  expect(failure).toBeInstanceOf(PackageTooLargeError);
  expect(failure.message).toBe(
    '@expo-google-fonts/noto-serif-sc@0.4.4 has 2 fonts, and bundling them all produces 80.1 MiB, over the 64 MiB limit. ' +
      'Remove "@expo-google-fonts/noto-serif-sc" from package.json and import only the fonts you use, each from its own path, ' +
      "such as import { NotoSerifSC_400Regular } from '@expo-google-fonts/noto-serif-sc/400Regular'. " +
      "Import useFonts from '@expo-google-fonts/noto-serif-sc/useFonts'. " +
      'Add each import path to package.json with version 0.4.4.',
  );
});

const folders = ['400Regular', '700Bold'];
const importable = {
  'index.js': rootIndex(folders),
  'useFonts.js': 'export function useFonts() {}',
  '400Regular/index.js': folderIndex('400Regular'),
  '700Bold/index.js': folderIndex('700Bold'),
};

it.each([
  {
    when: 'the import is already a subpath',
    job: { deep: '400Regular' },
    handle: `${name}/400Regular@0.4.4`,
  },
  {
    when: 'the package is not a Google Fonts package',
    job: { name: 'fixture' },
    handle: 'fixture@0.4.4',
  },
  {
    when: 'the largest font is over the limit by itself',
    fonts: [64 * MiB, MiB],
    output: '65.1 MiB of files, over the 64 MiB limit',
  },
  {
    when: 'the output has too many files',
    fonts: Array(maxOutputFiles).fill(0),
    output: '2,001 files, over the 2,000-file limit',
  },
  {
    when: 'the fonts have no folders of their own',
    package: {
      'index.js': folderIndex('400Regular') + folderIndex('700Bold'),
      'useFonts.js': importable['useFonts.js'],
    },
  },
  {
    when: 'a font folder exports another name',
    package: { ...importable, '700Bold/index.js': folderIndex('400Regular') },
  },
  {
    when: 'the output has a font that no folder exports',
    fonts: [30 * MiB, 30 * MiB, 30 * MiB],
    output: '90.1 MiB of files, over the 64 MiB limit',
  },
  { when: 'useFonts has no path of its own', package: { ...importable, 'useFonts.js': '' } },
])(
  'names the limit without advice on fonts when $when',
  async ({
    package: files = importable,
    fonts,
    job,
    handle = `${name}@0.4.4`,
    output = '80.1 MiB of files, over the 64 MiB limit',
  }) => {
    const directory = await writePackage(files);
    const failure = await check({ directory, fonts, ...job }).catch((e) => e);
    expect(failure).toBeInstanceOf(PackageTooLargeError);
    expect(failure.message).toBe(
      `Bundling ${handle} produces ${output} for one build. Try a smaller package. An older version may also fit.`,
    );
  },
);

it('accepts output at both limits', async () => {
  // The bundle is one of the files and holds 1 KiB
  const fonts = [64 * MiB - 1024, ...Array(maxOutputFiles - 2).fill(0)];
  await check({ directory: root, fonts });
});

function check({
  directory,
  fonts = [40 * MiB, 40 * MiB],
  deep,
  name: packageName = name,
}: {
  directory: string;
  fonts?: readonly number[] | undefined;
  deep?: string;
  name?: string;
}): Promise<void> {
  const job = { pkg: { name: packageName, version: '0.4.4' }, deep } as BuildJob;
  const files = fonts.map((size, i) => artifact(`assets/${i}/font.ttf`, size));
  return checkOutputSize(job, directory, [artifact('bundle.js', 1024), ...files]);
}

function artifact(filePath: string, size: number): Artifact {
  return { platform: 'ios', path: filePath, body: Buffer.alloc(size), encoding: 'identity' };
}

async function writePackage(files: Record<string, string>): Promise<string> {
  const directory = await fs.promises.mkdtemp(path.join(root, 'package-'));
  await Promise.all(
    Object.entries(files).map(([file, text]) => Bun.write(path.join(directory, file), text)),
  );
  return directory;
}

// Match the files that https://github.com/expo/google-fonts generates
function rootIndex(folders: string[]): string {
  return (
    "export * from './useFonts';\n\nexport { default as __metadata__ } from './metadata.json';\n" +
    folders.map((folder) => fontExport(folder, `./${folder}/`)).join('')
  );
}

function folderIndex(folder: string): string {
  return fontExport(folder, './');
}

function fontExport(folder: string, from: string): string {
  return `export const NotoSerifSC_${folder} = require('${from}NotoSerifSC_${folder}.ttf');\n`;
}
