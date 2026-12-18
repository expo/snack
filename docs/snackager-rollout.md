# Snackager rollout

[The Snackager API and the Snackager builder](snackager-sandboxed-builds.md) use the same image. Run the [Bun test suite](../snackager/README.md#run-tests) in CI while the Snackager API and its builds still run on Node. Test each runtime on native Linux x64 before enabling it in staging. Record the digest, compare results, then repeat in production. Keep the previous image and settings available for rollback.

| Release | Change | Check |
|---|---|---|
| 1 | Keep the Snackager API on Node with in-process builds. Deploy the [publication fix](../snackager/src/utils/publishBundle.ts) separately. | Fail a file upload. Other writes settle and neither redirects nor completion markers advance. |
| 2 | Set `SNACKAGER_BUILD_RUNTIME=node` in the Snackager API’s environment. | Check that the bundler process’s environment excludes the Snackager API’s secrets. Check cancellation, cleanup and peak memory with concurrent builds in the 5 GiB pod. |
| 3 | Change only `SNACKAGER_BUILD_RUNTIME` to `bun`. | Compare decoded bytes and failure types with release 2. |
| 4 | Select the [`bun-api` Docker target](../snackager/Dockerfile) in [Skaffold](../snackager/skaffold.yaml). | Check health, version, CORS, Redis, S3, error reporting and connection reuse through the load balancer. |
| 5 | Set `SNACKAGER_GZIP=1` on the Snackager API for builds in its pods. | Inspect S3 metadata and compare decoded bytes through CloudFront on iOS, Android and web. Restore plain bytes and invalidate the URL if a published object is unreadable. |
| 6 | Provision the [Snackager builder](#provisioning). | From a matching Snackager API pod, invoke the Snackager builder without publishing. Verify the image, the timeout, that the sandbox runs `snackager-bundler` offline, gzip and denial for an unauthorized caller. |
| 7 | Set `BUILDER_PACKAGES` to a comma-separated list of exact package names, then `*`. | Check failure rates, latency and memory. Confirm the Snackager API never builds in its pod after the Snackager builder fails. Roll back the Snackager builder on its own, as [Provisioning](#provisioning) describes. |
| 8 | Optionally set the Snackager builder module’s `noxcturnal_packages` for selected versioned handles. | Test the native addon on Linux x64 and compare behavior on every supported SDK. Check TSX, worklets, Router and codegen. |

Ship Redis failure caching separately from the change that moves builds into a bundler process. Before that change, pin a release of `smolpm` that supports `signal` and `maxPackumentBytes`. Pass the build signal and a decoded metadata limit to [`createRegistry`](../snackager/src/builder/registry.ts). Verify that cancelling a stalled lookup closes the connection and an oversized response stops before parsing.

Complete the first two [provisioning steps](#provisioning) before merging the manifest that selects the `snackager` service account, and the third before merging the workflow that deploys the Snackager builder. Merges deploy to staging automatically. Keep builds in the Snackager API’s pods available for rollback through the first week at full traffic.

## Provisioning

Use Atlantis for each Terraform change. Each deployment from the [Snack workflow](../.github/workflows/snackager.yml) deploys the image it builds to the Snackager builder in the same environment, then to the Snackager API. The workflow reads the Snackager builder’s URL from its Cloud Run service and sets it as the Snackager API’s `BUILDER_URL`.

1. In [terraform-iam](https://github.com/expo/terraform-iam), create the Snackager API and Snackager builder identities. Review the Atlantis deployer grants separately from runtime access. Check which principals inherit `run.routes.invoke` from the project or organization. An empty service policy still allows those callers.
2. In [Universe](https://github.com/expo/universe/tree/main/infrastructure/general-central/production), create the `snackager` Kubernetes service account in each namespace on `general-central`. Check for [identical namespace and service account names](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/workload-identity#identity_sameness) in other clusters sharing the workload identity pool.
3. Apply [Universe’s Snackager project](https://github.com/expo/universe/tree/main/infrastructure/snackager) to create each Snackager builder. It serves Cloud Run’s sample image until the next deployment. The Snackager builder ignores the module’s `runtime` setting; to undo a bad bundler, roll back to an earlier revision. Check that the plan preserves the S3 lifecycle rules.
4. In terraform-iam, grant each environment’s Snackager API `roles/run.invoker` on its Snackager builder. The Snackager API still builds every package itself until `BUILDER_PACKAGES` names it.

To roll back the Snackager builder alone, send its traffic to the previous revision with `gcloud run services update-traffic snackager-builder-ENVIRONMENT --region=us-central1 --to-revisions=REVISION=100`. Later deployments add revisions that receive no traffic until `gcloud run services update-traffic snackager-builder-ENVIRONMENT --region=us-central1 --to-latest` restores it.

## Comparison

Use an uncached handle, concurrent requests and a subsequent hit. `bypassCache` refreshes only registry metadata. Include `graphql-tag@2.13.0`, `react-native-paper@5.15.5`, `mapbox-gl@3.37.0`, a subpath and the known `react-native-screens@4.26.2` failure.

Compare decoded hashes through release 7. The transformer trial changes generated code. Use unpublished builds first, then a package-specific [cache version](../snackager/src/cache-busting.ts) so rollback can restore the previous Babel bundles.
