// One version's manifest, with only the fields Snackager reads
export type Package = {
  name: string;
  version: string;
  dependencies?: { [key: string]: string };
  devDependencies?: { [key: string]: string };
  peerDependencies?: { [key: string]: string };
  optionalDependencies?: { [key: string]: string };
};

// A package's dist-tags and version numbers, from its npm metadata
export type PackageSummary = {
  name: string;
  versions: string[];
  'dist-tags': { [key: string]: string };
};

export type GitSnackFiles = {
  [name: string]:
    | {
        type: 'CODE';
        contents: string;
      }
    | { type: 'ASSET'; contents: string };
};

export type GitSnackDependencies = {
  [key: string]: string;
};

export type GitSnackObj = {
  files: GitSnackFiles;
  dependencies: GitSnackDependencies;
  sdkVersion: string | null;
  date: string;
};
