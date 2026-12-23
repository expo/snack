# Sandboxed Snackager builds

[Rollout and rollback](snackager-rollout.md)

```text
Snack --> Snackager API (GKE) --> S3 --> CloudFront --> Snack
              |      ^
    build job |      | gzipped files
              v      |
   +---- Snackager builder (Cloud Run) ----+
   | Supervisor, Bun (AOT)                 | <--> npm
   |      | job, packages     ^ files      |
   |      v                   |            |
   | Sandboxed bundler, Bun (AOT)          |
   |   no network or credentials           |
   +---------------------------------------+
```

These programs build a package:

- The **Snackager API** runs on GKE. It answers Snack’s requests, sends each build job to the Snackager builder and publishes the result.
- The **supervisor** runs in the **Snackager builder**, a Cloud Run service. It starts a sandbox for each job, fetches npm packages for it, enforces the build’s limits, and checks and gzips the files the sandbox returns. It never unpacks or bundles packages.
- The **sandboxed bundler** runs in that sandbox. It installs the package from the tarballs the supervisor fetched and bundles it with webpack and Babel.

The Snackager API resolves versions, checks S3 and claims a build in Redis. It passes the package, platforms, public asset base and SDK dependency versions to the [supervisor](../snackager/builder/src/supervisor.ts), with an [ID token for the service URI](https://docs.cloud.google.com/run/docs/authenticating/service-to-service) from the GKE metadata server through Workload Identity.

[Cloud Run](https://docs.cloud.google.com/run/docs/code-execution) can reuse the supervisor across requests. Each request gets a fresh sandbox through [`sandbox do`](https://docs.cloud.google.com/run/docs/reference/sandbox-cli). Its flags are literals apart from a random sandbox name, and everything specific to a job reaches the sandboxed bundler inside the job on stdin. Each instance accepts one build at a time, and the supervisor refuses to start without the launcher. The builder image carries only the supervisor and the sandboxed bundler, compiled ahead of time by Bun, with no `node_modules` or API code. The Snackager builder’s service account needs no project roles. The sandbox has no network or credentials.

Cloud Run can reject a queued request before the supervisor receives it. It answers HTTP 429 or 500 when no instance is free in time, either because the service is at its maximum number of instances or because builds arrive faster than Cloud Run can start instances. The API sends the build again after either status. Cloud Run gives the reason in its log but not in the response, so the API also repeats a build whose instance died with HTTP 500. The API sends a build at most three times, because each repeat adds load while instances are short. It waits 1 second before the second attempt and 2 seconds before the third, and all three share its 360-second deadline for the builder request. [Cloud Run troubleshooting guide](https://docs.cloud.google.com/run/docs/troubleshooting#abort-request)

## Build boundary

The [sandboxed bundler](../snackager/builder/src/bundler.ts) asks the supervisor to resolve npm packages and stream tarballs over stdin and stdout. The supervisor downloads only previously resolved tarballs from the npm or Yarn registry. It rejects redirects, limits lookups and downloads to 4,000 each and caps tarball traffic at 256 MiB per build.

The supervisor stops the build when the API cancels the request or the build reaches 280 seconds. The deadline leaves time to delete the sandbox and report the failure before [Bun’s 300-second HTTP idle timeout](https://bun.com/docs/runtime/environment-variables#configuring-bun) and Cloud Run’s 360-second request timeout. If the build reaches its deadline, the API caches the package error for five minutes. Requests that encounter the cached error receive HTTP 422. After it expires, a new request can start another build.

The sandbox shares the instance’s memory. When the kernel kills the sandbox for exceeding that memory, the supervisor reports that the package ran out of memory, and the Snackager API caches that failure for a day.

[Frames](../snackager/shared/protocol.ts) start with two big-endian 32-bit byte counts for the JSON header and binary body. Log output goes to stderr. The HTTP response uses the same format and ends with a success or error frame.

The supervisor checks paths, platforms, duplicate files and total size. With `SNACKAGER_GZIP=1`, which the Snackager builder module sets, it gzips JavaScript and maps at level 6 when that saves space. The Snackager API verifies the received encoding and decoded size before writing anything. Each build allows 2,000 files and 64 MiB each of transmitted and decoded data. Every requested platform needs a `bundle.js`.

A package that exceeds 256 MiB of downloads, 2,000 files or 64 MiB of output gets HTTP 422 with a message that names the limit, and the Snackager API caches that failure for a day. The sandboxed bundler checks its output before sending it, because the supervisor stops reading at the limit and cannot say how large the output is. The supervisor checks again, since it does not trust the sandbox, and reports output over a limit as an unexpected failure.

The sandboxed bundler returns one copy of each asset, such as an image or a font, in the folder of one platform, the first by name that has an entry. Every platform’s bundle loads its assets from that folder. An asset’s path includes a hash of the names and contents of its files at every scale, because platforms can resolve the same asset to different files.

## Publication

Only the Snackager API publishes. It uploads the exact received bytes and sets `Content-Encoding: gzip` on compressed objects. It uploads each `bundle.js` after the files it loads, because the bundle is public at once if an overlapping build has already marked its platform complete. It waits for every file upload before writing redirects and completion markers. Redis records completion or failure after writes settle. When the Snackager builder fails, the build fails; the Snackager API never falls back to building the package itself.

The [optional loader](../snackager/builder/src/bundler/transformLoader.ts) uses noxcturnal only for selected versioned packages. Babel handles worklets, Expo Router, React Native codegen and unsupported transforms. The sandboxed bundler keeps class lowering enabled.
