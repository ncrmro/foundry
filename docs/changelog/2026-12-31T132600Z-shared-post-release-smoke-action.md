# Shared Post-Release Website Smoke Action & Reusable Workflow

- Added standalone reusable composite action `actions/post-release-smoke/` (`action.yml`, `index.mjs`, `diff.mjs`, `lighthouse.mjs`, `s3-sigv4.mjs`, `index.test.mjs`) and Forgejo 17 reusable workflow `.forgejo/workflows/post-release-smoke.yaml` (mirrored at `docs/runbooks/k8s/base/files/post-release-smoke.yaml`).
- Captures full-page homepage screenshots (`animations: "disabled"`), runs homepage Lighthouse (with explicit `--remote-debugging-port` Chromium launch and Playwright CDP/DOM fallback), resolves `robots.txt`, `/.well-known/release.json` / `/version.json`, and `sitemap.xml` / Astro `<sitemapindex>`, randomly samples public pages with screenshots, validates OpenGraph/Twitter social graph metadata + `og:image` + social card preview screenshots, persists short-lifetime artifacts (7-day retention + prefix-jailed RustFS pruning), and emits cache-backed diff annotations.
- Hardened against batch adversarial review (`gpt-6.3-astra`, `gemini-4-neon`, `claude-fable-5-2`): pinned `playwright@1.66.1` + `lighthouse@13.9.1`, pinned 40-char SHAs for `actions/cache` and `forgejo/upload-artifact`, removed shell interpolation of `openbao_secret_path`, scoped S3 credentials to the smoke step via step outputs, enforced strict prefix/5xx/DELETE checks in S3 pruning, and sanitized workflow outputs/annotations.

## Observability

- Observability: N/A (CI verification surface; emits Forgejo/GitHub Actions `::notice::`/`::warning::` annotations, `$GITHUB_STEP_SUMMARY` diff tables, and optional Grafana `/api/annotations` with tags `["workerd", "post-release-smoke", "<site>", "diff"]`).

## Product metrics

- Product metrics: N/A (CI verification surface; longitudinal Lighthouse and visual-diff receipts are emitted in `smoke-report.json` and `diff-annotation.json` for downstream DuckDB ingestion).
