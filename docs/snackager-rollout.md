# Snackager rollout

[The Snackager API and the Snackager builder](snackager-sandboxed-builds.md) deploy separate images built from the same commit, and the Snackager API sends every build to the Snackager builder. Both run on Bun: the API runs TypeScript directly from [snackager/api/Dockerfile](../snackager/api/Dockerfile), and the builder runs as compiled programs from [snackager/builder/Dockerfile](../snackager/builder/Dockerfile). Enable each release in staging first: record both image digests, compare results with the packages under [Comparison](#comparison), then repeat in production. Keep the previous images and settings available for rollback.

| Release | Change | Check |
|---|---|---|
| 1 | Optionally set the Snackager builder module’s `noxcturnal_packages` for selected versioned handles. | Test the native addon on Linux x64 and compare behavior on every supported SDK. Check TSX, worklets, Router and codegen. |

The Snackager builder does not yet cancel a stalled registry lookup or limit decoded package metadata, because the pinned `smolpm` canary lacks `signal` and `maxPackumentBytes`. When a release adds them, pin it and pass the build signal and a decoded metadata limit to [`createRegistry`](../snackager/builder/src/registry.ts). Verify that cancelling a stalled lookup closes the connection and an oversized response stops before parsing.

## Provisioning

Use Atlantis for each Terraform change. Each deployment from the [Snack workflow](../.github/workflows/snackager.yml) builds both images, deploys the builder image (`snackager-builder`) to the Snackager builder in the same environment, then deploys the API image (`snackager`) to the Snackager API. The workflow reads the Snackager builder’s URL from its Cloud Run service and sets it as the Snackager API’s `BUILDER_URL`.

1. In [terraform-iam](https://github.com/expo/terraform-iam), create the Snackager API and Snackager builder identities. Review the Atlantis deployer grants separately from runtime access. Check which principals inherit `run.routes.invoke` from the project or organization. An empty service policy still allows those callers.
2. In [Universe](https://github.com/expo/universe/tree/main/infrastructure/general-central/production), create the `snackager` Kubernetes service account in each namespace on `general-central`. Check for [identical namespace and service account names](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/workload-identity#identity_sameness) in other clusters sharing the workload identity pool.
3. Apply [Universe’s Snackager project](https://github.com/expo/universe/tree/main/infrastructure/snackager) to create each Snackager builder. It serves Cloud Run’s sample image until the next deployment. The Snackager builder ignores the module’s `runtime` setting; to undo a bad bundler, roll back to an earlier revision. Check that the plan preserves the S3 lifecycle rules.
4. In terraform-iam, grant each environment’s Snackager API `roles/run.invoker` on its Snackager builder. Grant it before the workflow first deploys to that environment, because from then on the Snackager API sends every build to the Snackager builder.

To roll back the Snackager API, run `kubectl -n ENVIRONMENT rollout undo deployment/snackager`. To roll back the Snackager builder alone, send its traffic to the previous revision with `gcloud run services update-traffic snackager-builder-ENVIRONMENT --region=us-central1 --to-revisions=REVISION=100`. Later deployments add revisions that receive no traffic until `gcloud run services update-traffic snackager-builder-ENVIRONMENT --region=us-central1 --to-latest` restores it.

The Snackager builder needs a Snackager API that uploads each `bundle.js` after the files it loads. Before rolling the API back to a release that uploads them together, roll back the builder to a release that keeps each platform’s assets in its own folder, then wait six minutes for its running builds to finish. To go forward again, deploy the API before sending traffic to the newer builder.

The Snackager API needs a Snackager builder that switches asset URLs to `scopedBase` and reports `sdkDependent` on the final frame of every build. With an older builder, every uncached build fails, so restore the builder’s traffic with `--to-latest` before deploying this API. The workflow deploys the builder first; before rolling the builder back past that protocol change, roll back the API first and wait six minutes for running builds to finish.

## Comparison

After deploying the API to staging, check `/status`, `/version` and CORS through the load balancer. Verify that Sentry reports errors under the deployed revision. Check the load balancer logs for HTTP 502 responses when it reuses idle connections.

Check Redis and S3 with an uncached handle, concurrent requests and a subsequent hit. `bypassCache` refreshes only registry metadata. Include `graphql-tag@2.13.0`, `react-native-paper@5.15.5`, `mapbox-gl@3.37.0`, a subpath and the known `react-native-screens@4.26.2` failure.

Compare decoded hashes for every release except the noxcturnal trial, which changes generated code. For the trial, use unpublished builds first, then a package-specific [cache version](../snackager/api/src/cache-busting.ts) so rollback can restore the previous Babel bundles.
