import fs from 'node:fs';
import path from 'node:path';

import type { Artifact } from '../../../shared/artifacts';
import { PackageTooLargeError } from '../../../shared/errors';
import { type BuildJob, maxOutputBytes, maxOutputFiles, MiB } from '../../../shared/protocol';

type Font = { name: string; folder: string };

// Fail when the output exceeds a limit, with a message that names the package and how much it
// produced. The supervisor enforces the same limits, but it stops reading there, so it cannot say
// how large the output is or tell a large package from a faulty bundler.
export default async function checkOutputSize(
  { pkg, deep }: BuildJob,
  packageDirectory: string,
  files: Artifact[],
): Promise<void> {
  const size = totalSize(files);
  if (size <= maxOutputBytes && files.length <= maxOutputFiles) {
    return;
  }

  // Round up to a tenth, so a size just over the limit does not read as the limit
  const mebibytes = Math.ceil((size / MiB) * 10) / 10;
  if (size > maxOutputBytes && !deep && pkg.name.startsWith('@expo-google-fonts/')) {
    const advice = await adviseSingleFonts(pkg, packageDirectory, files, mebibytes);
    if (advice) {
      throw new PackageTooLargeError(advice);
    }
  }
  const output =
    size > maxOutputBytes
      ? `${mebibytes} MiB of files, over the ${maxOutputBytes / MiB} MiB limit`
      : `${files.length.toLocaleString('en-US')} files, over the ${maxOutputFiles.toLocaleString('en-US')}-file limit`;
  throw new PackageTooLargeError(
    `Bundling ${pkg.name}${deep ? `/${deep}` : ''}@${pkg.version} produces ${output} for one build. ` +
      'Try a smaller package. An older version may also fit.',
  );
}

// Explain how to import single fonts from a Google Fonts package that is too large to bundle whole.
// Return null when importing them would not work.
async function adviseSingleFonts(
  pkg: BuildJob['pkg'],
  packageDirectory: string,
  files: Artifact[],
  mebibytes: number,
): Promise<string | null> {
  const fontFiles = files.filter((file) => /\.(ttf|otf)$/.test(file.path));
  const largestFont = Math.max(0, ...fontFiles.map((file) => file.body.length));
  // A font's own bundles hold less code than the whole package's
  const largestImport = largestFont + totalSize(files) - totalSize(fontFiles);
  const fonts = await findImportableFonts(packageDirectory);
  if (fonts.length !== fontFiles.length || largestImport > maxOutputBytes) {
    return null;
  }

  const { name, folder } = fonts.find((font) => font.folder === '400Regular') ?? fonts[0];
  return (
    `${pkg.name}@${pkg.version} has ${fonts.length} fonts, and bundling them all produces ${mebibytes} MiB, over the ${maxOutputBytes / MiB} MiB limit. ` +
    `Remove "${pkg.name}" from package.json and import only the fonts you use, each from its own path, such as import { ${name} } from '${pkg.name}/${folder}'. ` +
    `Import useFonts from '${pkg.name}/useFonts'. ` +
    `Add each import path to package.json with version ${pkg.version}.`
  );
}

function totalSize(files: Artifact[]): number {
  return files.reduce((size, file) => size + file.body.length, 0);
}

// Find the fonts that the package exports both from its root and from a folder of their own, which
// packages before 0.3.0 do not have. Building such a path is no test of it, because a missing path
// in a package with type definitions builds an empty bundle. The package's generator writes one
// export per line: https://github.com/expo/google-fonts
async function findImportableFonts(packageDirectory: string): Promise<Font[]> {
  const read = (name: string): Promise<string> =>
    fs.promises.readFile(path.join(packageDirectory, name), 'utf8').catch(() => '');
  if (!(await read('useFonts.js'))) {
    return [];
  }
  const fonts: Font[] = [];
  const rootExports = /^export const (\w+) = require\('\.\/(\w+)\/([\w-]+\.(?:ttf|otf))'\);$/gm;
  for (const [, name, folder, file] of (await read('index.js')).matchAll(rootExports)) {
    const folderIndex = await read(`${folder}/index.js`);
    if (folderIndex.includes(`export const ${name} = require('./${file}');`)) {
      fonts.push({ name, folder });
    }
  }
  return fonts;
}
