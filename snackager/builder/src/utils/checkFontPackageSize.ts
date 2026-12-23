import fs from 'node:fs';
import path from 'node:path';

import type { Artifact } from '../../../shared/artifacts';
import { PackageTooLargeError } from '../../../shared/errors';
import { type BuildJob, maxOutputBytes, MiB } from '../../../shared/protocol';

type Font = { name: string; folder: string };

// Fail with advice to import single fonts when a Google Fonts package is too large to bundle whole
// and importing them would work. Let any other output through for the supervisor to check, since it
// enforces the limit.
export default async function checkFontPackageSize(
  { pkg, deep }: BuildJob,
  packageDirectory: string,
  files: Artifact[],
): Promise<void> {
  const size = totalSize(files);
  if (size <= maxOutputBytes || deep || !pkg.name.startsWith('@expo-google-fonts/')) {
    return;
  }
  const fontFiles = files.filter((file) => /\.(ttf|otf)$/.test(file.path));
  const largestFont = Math.max(0, ...fontFiles.map((file) => file.body.length));
  // A font's own bundles hold less code than the whole package's
  const largestImport = largestFont + size - totalSize(fontFiles);
  const fonts = await findImportableFonts(packageDirectory);
  if (fonts.length !== fontFiles.length || largestImport > maxOutputBytes) {
    return;
  }

  // Round up to a tenth, so a size just over the limit does not read as the limit
  const mebibytes = Math.ceil((size / MiB) * 10) / 10;
  const { name, folder } = fonts.find((font) => font.folder === '400Regular') ?? fonts[0];
  throw new PackageTooLargeError(
    `${pkg.name}@${pkg.version} has ${fonts.length} fonts, and bundling them all produces ${mebibytes} MiB, over the ${maxOutputBytes / MiB} MiB limit. ` +
      `Remove "${pkg.name}" from package.json and import only the fonts you use, each from its own path, such as import { ${name} } from '${pkg.name}/${folder}'. ` +
      `Import useFonts from '${pkg.name}/useFonts'. ` +
      `Add each import path to package.json with version ${pkg.version}.`,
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
