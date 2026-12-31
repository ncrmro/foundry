# Tiered post-release smoke levels and sanitized HAR capture

- Added `smoke_level` (`auto`, `quick`, `full`, `debug`) and `record_har` (`auto`, `true`, `false`) inputs and outputs to `actions/post-release-smoke` and `.forgejo/workflows/post-release-smoke.yaml` (plus synced `docs/runbooks/k8s/base/files/post-release-smoke.yaml`).
- `resolveSmokeProfile` derives `quick` (3 sampled sitemap pages) on `main`, `full` (expanded sitemap sample up to 25 pages across up to 10 child sitemaps) on `v*` tags / `release` events, and `debug` (full + sanitized HAR) on `v*-debug*` tags or explicit dispatch. Passing `sample_count: "0"` or `""` preserves level-derived defaults while explicit numeric callers remain compatible.
- Implemented `sanitizeHar` and out-of-band temp HAR capture (`mode: "minimal", content: "omit"`) in `os.tmpdir()`, stripping `Authorization`, `Cookie`, `Set-Cookie`, `X-Vault-Token`, `X-Auth-*`, `X-Wiki-*`, `X-Kanidm-*`, cookies, request/response bodies, third-party origins, and sensitive query parameters before writing `network.har` to the artifact directory.
- Fixed default `OPENBAO_ADDR` in `.forgejo/workflows/post-release-smoke.yaml` to `https://openbao.ncrmro.com`.
- Observability: N/A
- Product metrics: N/A
