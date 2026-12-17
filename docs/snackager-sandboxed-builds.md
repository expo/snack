# Sandboxed Snackager builds

[Rollout and rollback](snackager-rollout.md)

```text
Client --> Snackager (Bun, GKE) <--> Redis
             |        ^       |
 POST /build |        | gzip  +--> S3 --> CloudFront --> Client
             v        |
       +------ Cloud Run service ------+
       | Bun HTTP server               | <--> npm
       |    | sandbox do   ^ raw files |
       |    v              |           |
       | Fresh sandbox (Bun or AoT)    |
       | webpack, offline              |
       | Babel or opt-in noxcturnal    |
       +-------------------------------+
```

The API resolves versions, checks S3 and claims a build in Redis. It passes the package, platforms, public asset base and SDK dependency versions to the [builder](../snackager/src/builder/server.ts). The Google authentication library obtains an [ID token for the service URI](https://docs.cloud.google.com/run/docs/authenticating/service-to-service) through Workload Identity.

[Cloud Run](https://docs.cloud.google.com/run/docs/code-execution) can reuse the HTTP server. Each request gets a fresh sandbox through [`sandbox do`](https://docs.cloud.google.com/run/docs/reference/sandbox-cli). Each instance accepts one build at a time and refuses to start without the launcher. The builder service account needs no project roles. The sandbox has no network or credentials. A child on GKE shares the pod’s privileges and is only a migration step. Its Node heap is capped at 40% of the container’s memory limit, so a large build fails on its own: exceeding the limit stops every process in the container, the API included, because the kubelet leaves [`singleProcessOOMKill`](https://kubernetes.io/docs/reference/config-api/kubelet-config.v1beta1/) off on cgroup v2 nodes.

## Build boundary

The [worker](../snackager/src/builder/worker.ts) asks the server to resolve npm packages and stream tarballs over stdin and stdout. The server downloads only previously resolved tarballs from the npm or Yarn registry. It rejects redirects, limits lookups and downloads to 1,000 each and caps tarball traffic at 256 MiB per build. Cancellation and the 330-second deadline trigger cleanup before the 360-second service timeout.

[Frames](../snackager/src/builder/protocol.ts) start with two big-endian 32-bit byte counts for the JSON header and binary body. Log output goes to stderr. The HTTP response uses the same format and ends with a success or error frame.

The server checks paths, platforms, duplicate files and total size. It gzips JavaScript and maps at level 6 when that saves space. The API verifies the received encoding and decoded size before writing anything. Each build allows 2,000 files and 64 MiB each of transmitted and decoded data. Every requested platform needs a `bundle.js`.

## Publication

Only the API publishes. It uploads the exact received bytes and sets `Content-Encoding: gzip` on compressed objects. It waits for every file upload before writing redirects and completion markers. Redis records completion or failure after writes settle. A transport error never selects another runtime.

The [optional loader](../snackager/src/bundler/transformLoader.ts) uses noxcturnal only for selected versioned packages. Babel handles worklets, Expo Router, React Native codegen and unsupported transforms. The worker keeps class lowering enabled.
