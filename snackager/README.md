# snackager

Service to generate Expo Snack bundles from NPM packages. This is the API server for snackager.eascdn.net.

> Before running any Snackager scripts, make sure you have followed **all the steps** in the [Contributing Guide](../CONTRIBUTING.md).

## Test package bundling

Use `yarn bundle [package-spec]` to test bundling of a specific NPM package. This bypasses any caches and does not write any bundles to the S3 bucket.

```sh
yarn bundle react-native-elements | ../node_modules/.bin/bunyan
```

## Run tests

Use Bun 1.5.0 to match CI. Run `yarn test` or `bun run test` for unit tests. The script ignores local environment files and runs two workers with each test file isolated. A bare `bun test` lets module mocks leak between files and fails the suite.

Unit tests need no cloud credentials. Pass a path or filename to focus on one area.

```sh
yarn test bundler
```

Run `yarn test:e2e` for end-to-end tests with local Git repositories and packages from the public registry. Run `yarn lint` to check types and lint both suites.

Run `yarn coverage` for a table of statement, branch, function and line coverage and an LCOV report in `coverage/lcov.info`. The totals include untested source files. Branches cover `if` and ternary arms, switch case entries, default initializers, loop predicates and both paths of short-circuit expressions such as `?.` and `??=`. Run `yarn coverage text-summary` for totals only.

The build status tests use a disposable Redis instance on localhost. To include them locally, set `SNACKAGER_TEST_REDIS_PORT` to its port when running `yarn test`. CI supplies the port of its Redis service. Use a dedicated test instance and keep the staging Redis proxy on a different port.

## Git import cache privacy

New Git import cache objects use [S3's private default](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html)
and disable HTTP caching. From `snackager`, run `node scripts/privatizeGitImportCache.js BUCKET`
to preview resetting every object's ACL to private, including historical versions. Replace `BUCKET`
with the value of `IMPORTS_S3_BUCKET`. Set `S3_REGION` to the bucket's region to avoid a redirect
on each request. Otherwise the script starts in `AWS_REGION` or defaults to `us-east-1`.
Add `--apply` to make the changes.
Use AWS credentials with `s3:ListBucketVersions` and `s3:PutObjectVersionAcl` permissions. Bucket policies
and CDN access must also deny anonymous reads. Previously downloaded copies and saved Snacks remain
available.

## Development server

> Running the development server is not yet possible for external contributors as it requires protected secrets.

Use `yarn start` to run the Snackager development server. By default the local server will always connect to the staging database and proxy the staging redis proxy. If you'd like to connect them to production instead, edit the `k8s/development/kustomization.yaml` file to include `../production` instead of `../staging` and run `yarn start:production` instead.

To get a bundle, do a `GET` request with the following format:

```sh
/bundle/[name]@[version]?platforms=ios,android
```

Example:

```sh
curl "http://localhost:3012/bundle/react-native-paper@4.1.0?platforms=ios,android,web"
```

You can specify a semver range in `[version]`, e.g. - `^12.4.5`, or omit it to get the `latest` version.

If the module is not bundled yet, the API returns a JSON object with `{ pending: true }` and kicks off the bundling. If the module is already bundled, the API returns a JSON object containing the exact version, hash and list of dependencies of the module. The module can be fetched from S3.

Deployed Snackager stores JavaScript and source maps in S3 with `Content-Encoding: gzip` when [the Snackager builder's compression](../docs/snackager-sandboxed-builds.md#build-boundary) saves space. Local builds store plain files. Use `curl --compressed` to read either compressed or plain bundles over HTTP.

The code is transpiled and bundled with `webpack` and `expo` preset. Any dependencies of the library are bundled as well except `react`, `react-native` and `expo`. To use the code, you'd do something like this:

```js
global.__snack_exports = {};
global.__snack_require = name => {
  switch (name) {
    case 'react':
      return require('react');
    case 'react-native':
      return require('react-native');
    case 'expo':
      return require('expo');
  }
};

eval(`
(function(require, exports) {
  ${code}
  ;
})(global.__snack_require, global.__snack_exports);
`);
```

After the `eval`, the module will be available under `global.__snack_exports`.

### Debugging

Set `DEBUG_LOCAL_FILES=true` to leave temp files and write all files to disk instead of using MemoryFS. This will disable checking for files on S3 and uploading files. The files will be written to `$TMPDIR/snackager`.

> `DEBUG_LOCAL_FILES` is always set to true when running locally. Edit `k8s/development/kustomization.yaml` to change this.

To force rebuilding a package, pass `rebuild=true` when requesting to bundle a package. Note that this can only be enabled when `DEBUG_LOCAL_FILES` is specified.

When `DEBUG_LOCAL_FILES`, you can also fetch the output files at `/serve`, e.g. -

```sh
curl http:/localhost:3012/serve/react-navigation@3.3.2-ios/bundle.js
```

You can replace the cloudfront URL with `http://snackager.expo.test/serve` in the Snack app to debug it with local files. You will need to run `adb reverse tcp:30001 tcp:3001` when debugging on Android device. Don't forget to remove the cache first with `FileSystem.deleteAsync` to remove existing cached version in the Snack app.
