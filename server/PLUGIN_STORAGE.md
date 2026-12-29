# Private storage for static plugins

Register `PluginPackageStorage` as a Nest provider in the plugin service's module. It takes no constructor arguments. Configuration is read when the provider is created. A missing or invalid configuration leaves URL plugins and server startup available. Storage operations fail closed. Never expose credentials, object keys, storage errors, package contents or signed URLs to logs or clients.

## Configure the server

Provision a dedicated private, general-purpose S3-compatible bucket. Block public access. Use a separate service identity and a secret manager. Never copy skill credentials or grant the skill service new permissions.

| Variable                      | Value                                                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLUGIN_S3_ENDPOINT`          | Trusted HTTPS origin without credentials, path, query or fragment. Only isolated tests may use HTTP on `127.0.0.1` with path-style addressing. |
| `PLUGIN_S3_REGION`            | Signing region of the bucket. Cross-region redirects are disabled.                                                                             |
| `PLUGIN_S3_BUCKET`            | Private bucket name.                                                                                                                           |
| `PLUGIN_S3_ACCESS_KEY_ID`     | Explicit service access key ID.                                                                                                                |
| `PLUGIN_S3_SECRET_ACCESS_KEY` | Matching service secret.                                                                                                                       |
| `PLUGIN_S3_FORCE_PATH_STYLE`  | `true` (default) or `false`. Use `true` for local MinIO.                                                                                       |

Limit access to `arn:aws:s3:::<bucket>/plugins/v1/*`. Allow conditional PutObject, GetObject and DeleteObject. Permit GetObjectVersion and DeleteObjectVersion where required, including for explicit `versionId=null`. The application never lists objects or modifies ACLs, policies, bucket settings or versioning. Protect the prefix against all other writers and automatic expiry. Prefer a versioned bucket. Preserve exact versions and null-version semantics across any storage migration. Test compatibility before changing endpoints, bucket policies or versioning.

## Verify before enabling uploads

Use disposable data and a fresh installation and revision. Verify the following with the deployment's storage implementation and a restricted test identity.

1. Confirm one conditional PUT with `If-None-Match: *` returns HTTP 200 with an ETag. A second PUT for the same live key must return 412 and leave the original intact. Never enable a backend that ignores the condition.
2. Store the exact version returned by the first PUT. An absent version header is database NULL. Preserve the literal string `"null"` separately. GET and DELETE explicitly address the null version in either case. Require the original GET version header semantics, byte count and SHA-256. Confirm another account cannot retrieve the same revision by changing the owner.
3. Verify deletion of a specific version returns 204 without a delete marker, leaves other versions intact and can be retried safely. Check read-only credentials reject writes and deletes. Confirm anonymous access is denied.
4. Test a lost PUT response and interrupted reads. Keep ambiguous writes isolated for reconciliation. Do not publish a revision until the service has read it back, revalidated the approved package and committed the current pointer.

## Operational limits and recovery

One object holds the approved static file set as UTF-8 JSON with a ceiling of 1,572,864 bytes. The package validator enforces the lower raw file limits. Object keys use `plugins/v1/<SHA-256 of JSON.stringify([userId, installationId])>/<revisionId>`. Only the service constructs this scope after authenticating the owner. Each attempt requires a fresh revision. No execution results belong in storage.

Each call makes one SDK attempt with a 10-second deadline. Pass a shorter abort signal for interactive reads. A successful PUT acknowledgement supplies the version even if the caller has since cancelled. Only confirmed, unreferenced revisions may enter automatic deletion. On a definite rejection or 412, never delete the existing object. On an uncertain PUT or database commit, reconcile operation receipts, in-flight requests, all retained database pointers, exact object versions, lengths and digests under separate authorization. Do not replay writes or sweep a prefix. Retain unresolved records for review. Recheck authorization before delivering bytes. A failed delete must remain pending for an explicit retry of the same key and version.
