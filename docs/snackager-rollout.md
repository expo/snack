# Snackager rollout

[Snackager and the Cloud Run builder](snackager-sandboxed-builds.md) use the same image. Run the [Bun test suite](../snackager/README.md#run-tests) in CI while the API and builds still run on Node. Test each runtime on native Linux x64 before enabling it in staging. Record the digest, compare results, then repeat in production. Keep the previous image and settings available for rollback.

| Release | Change | Check |
|---|---|---|
| 1 | Keep the Node API and in-process build. Deploy the [publication fix](../snackager/src/utils/publishBundle.ts) separately. | Fail a file upload. Other writes settle and neither redirects nor completion markers advance. |
| 2 | Set `SNACKAGER_BUILD_RUNTIME=node` in the API environment. | Check that the child environment excludes API secrets. Check cancellation, cleanup and peak memory with concurrent builds in the 5 GiB pod. |
| 3 | Change only `SNACKAGER_BUILD_RUNTIME` to `bun`. | Compare decoded bytes and failure types with release 2. |
| 4 | Select the [`bun-api` Docker target](../snackager/Dockerfile) in [Skaffold](../snackager/skaffold.yaml). | Check health, version, CORS, Redis, S3, error reporting and connection reuse through the load balancer. |
| 5 | When a tagged compiler supports the hardening flags, pin its Alpine image by digest, build with `compile_worker=1`, then select `SNACKAGER_BUILD_RUNTIME=aot`. | Compare the compiled worker with Bun JavaScript. Keep JavaScript if the compiler or checks are unavailable. |
| 6 | Set `SNACKAGER_GZIP=1` on the API for local builds. | Inspect S3 metadata and compare decoded bytes through CloudFront on iOS, Android and web. Restore plain bytes and invalidate the URL if a published object is unreadable. |
| 7 | Provision the [private service](#provisioning). Set only `BUILDER_URL`. | From a matching API pod, invoke the service without publishing. Verify the image, timeout, offline sandbox, gzip and IAM denial for other callers. |
| 8 | Set `BUILDER_PACKAGES` to a comma-separated list of exact package names, then `*`. | Check failure rates, latency and memory. Confirm a failed remote build never runs locally. Roll back the builder digest independently. |
| 9 | Optionally set the builder module’s `noxcturnal_packages` for selected versioned handles. | Test the native addon on Linux x64 and compare behavior on every supported SDK. Check TSX, worklets, Router and codegen. |

Ship Redis failure caching separately from the worker change. Before deploying the manifest that selects the `snackager` service account, complete the first two [provisioning steps](#provisioning). Keep the local runner available for rollback through the first week at full traffic.

## Provisioning

Use Atlantis for each Terraform change. The [Snack workflow](../.github/workflows/snackager.yml) records the pushed image reference in its job summary.

1. In [terraform-iam](https://github.com/expo/terraform-iam), create the API and builder identities. Keep `snackager_invokers` empty. Review the Atlantis deployer grants separately from runtime access.
2. In [Universe](https://github.com/expo/universe/tree/main/infrastructure/general-central/production), create the `snackager` Kubernetes service account in each namespace on `general-central`. Deploy the API with `serviceAccountName: snackager`.
3. Set `digest` in [Universe’s Snackager project](https://github.com/expo/universe/tree/main/infrastructure/snackager) to the tested `sha256:…` value. A null digest leaves the service unprovisioned. Set `runtime = "aot"` only if the image includes the tested executable. The default is Bun JavaScript. Check that the plan preserves the S3 lifecycle rules. Promote the same digest to production.
4. Add the environment to `snackager_invokers` in terraform-iam. Use the Terraform `builder_url` output as the API’s `BUILDER_URL`. Check inherited access as well as the service policy.

## Comparison

Use an uncached handle, concurrent requests and a subsequent hit. `bypassCache` refreshes only registry metadata. Include `graphql-tag@2.13.0`, `react-native-paper@5.15.5`, `mapbox-gl@3.37.0`, a subpath and the known `react-native-screens@4.26.2` failure.

Compare decoded hashes through release 8. The transformer trial changes generated code. Use unpublished builds first, then a package-specific [cache version](../snackager/src/cache-busting.ts) so rollback can restore the previous Babel bundles.
