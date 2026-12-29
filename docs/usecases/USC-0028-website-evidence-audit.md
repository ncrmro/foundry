# USC-0028: Standardized Website Audit & Playwright Evidence Bundle

Extend [`USC-0024`](USC-0024-ephemeral-pr-previews.md) PR previews into a uniform website quality, discovery, and performance evidence gate that works identically for **static S3/RustFS preview bundles** and **Astro / Cloudflare Worker** deployments.

Every run produces uncompressed, open-format artifacts (`ATIF-v1.8`, minimal `HAR`, Lighthouse JSON/HTML, discovery crawl JSON, and desktop/mobile PNG screenshots) directly queryable over DuckDB `httpfs` without bespoke ETL glue.

## Trigger & Flow

1. **Target Resolution (`actions/website-audit`):**
   - **Static S3/RustFS preview bundle:** Either publish `dist/` via [`actions/pages-publish`](../../actions/pages-publish/action.yml) and pass its live `url` as `target_url`, or pass `source_dir: dist` so `actions/website-audit` serves the static output on an ephemeral `127.0.0.1` HTTP server.
   - **Astro / Cloudflare Worker deployment:** Either pass a live/preview `target_url` (e.g., a Cloudflare preview Worker URL) or pass `start_command` (e.g., `pnpm preview --host 127.0.0.1 --port 4321` or `wrangler dev --port 4321`) with `ready_path: /`.
2. **Discovery & Sitemap Audit:**
   - Fetches and validates `/robots.txt`, `/sitemap.xml` (including `<sitemapindex>` child sitemaps and ISO-8601 `<lastmod>` coverage), `/rss.xml`, `/llms.txt`, `/index.json`, and `/version.json`.
   - Crawls configured `routes` plus bounded sitemap URLs (`max_pages`, default 25), recording per-page HTTP status, redirect count, TTFB, `robots_allowed`, `noindex` / `X-Robots-Tag`, self-matching `<link rel="canonical">`, OpenGraph (`og:*`), valid JSON-LD (`application/ld+json`), and cross-artifact membership (`in_sitemap`, `in_rss`, `in_llms_txt`, `in_index_json`) into uncompressed `discovery-audit.json`.
3. **Playwright Evidence Bundle:**
   - Launches headless Chromium with **`recordHar: { path: "network.har", mode: "minimal", content: "omit" }`** (strictly uncompressed per `AGENTS.md`).
   - Captures desktop (`1280×800`) and mobile (`390×844`) full-page screenshots, verifies zero horizontal overflow, and fails closed on any `console.error` or `pageerror`.
   - Summarizes HAR transfer size, status breakdown, and average request latency into `har-summary.json`.
4. **Lighthouse Audit:**
   - Runs Lighthouse against the resolved target URL (Performance, Accessibility, Best Practices, SEO) and writes uncompressed `lighthouse-report.json`, `lighthouse-summary.json`, and `lighthouse-report.html`.
   - Enforces optional minimum category thresholds (`min_performance`, `min_accessibility`, `min_best_practices`, `min_seo`).
5. **Uncompressed `ATIF-v1.8` & Optional RustFS Upload:**
   - Emits `atif.json` validated against Foundry's `ATIF-v1.8` contract (`scripts/validate-atif.mjs`) with `extra.website_audit` containing run-level KPIs and page-level rows for direct DuckDB `httpfs` querying via [`50_website_audit.sql`](../runbooks/duckdb/evals/50_website_audit.sql).
   - Optionally publishes the uncompressed evidence folder to `foundry/pages/<owner>/<repo>/{pr,runs}/<ref>/audit/` via `actions/pages-publish`.

```text
PR opened / main push / scheduled audit
  -> Target: Static S3/RustFS preview URL | local source_dir | Astro/Worker preview URL | start_command
  -> actions/website-audit
       |- discovery-audit.json  (robots.txt, sitemap.xml + <lastmod>, canonical, noindex, rss.xml, OG, JSON-LD, llms.txt, index.json)
       |- network.har           (uncompressed, { mode: "minimal", content: "omit" }) + har-summary.json
       |- screenshots/          (desktop-home.png, mobile-home.png + zero console/pageerror check)
       |- lighthouse-*.{json,html} (Performance, Accessibility, Best Practices, SEO)
       `- atif.json             (uncompressed ATIF-v1.8 summary queryable via DuckDB httpfs)
  -> [Optional] actions/pages-publish -> foundry/pages/<owner>/<repo>/{pr,runs}/<ref>/audit/
```

## Storage & Security Boundaries

- **Single-Bucket Uncompressed Evidence:** All audit artifacts (`atif.json`, `discovery-audit.json`, `network.har`, `lighthouse-report.json`, `screenshots/*.png`) are stored uncompressed under `foundry/pages/<owner>/<repo>/...` so DuckDB `httpfs` reads them directly without decompression.
- **Minimal HAR Privacy Guard:** HAR capture MUST use `{ mode: "minimal", content: "omit" }` so response bodies and private payloads are never written to public `pages/` prefixes.
- **No Private Identifiers or Secrets:** Canonical workflows, templates, and examples use generic placeholders (`example.com`, `example-org/website`). Never pass API keys or session cookies to public preview audits; gate `publish_evidence: true` on same-repo branches rather than untrusted fork PRs.

## Reference Artifacts

- **Reusable composite action:** [`actions/website-audit/action.yml`](../../actions/website-audit/action.yml) + unit tests [`actions/website-audit/index.test.mjs`](../../actions/website-audit/index.test.mjs).
- **Canonical reusable workflow:** [`docs/runbooks/k8s/base/files/website-audit.yaml`](../runbooks/k8s/base/files/website-audit.yaml) (mirrored at [`.forgejo/workflows/website-audit.yaml`](../../.forgejo/workflows/website-audit.yaml), symlinked at [`actions/workflows/website-audit.yaml`](../../actions/workflows/website-audit.yaml), offline smoke via `pnpm act:website-audit`).
- **Starter workflow template:** [`templates/workflows/website-audit.yaml`](../../templates/workflows/website-audit.yaml).
- **Self-contained example & fixture:** [`examples/usecases/website-evidence-audit/`](../../examples/usecases/website-evidence-audit/README.md).
- **DuckDB `httpfs` analytics macros:** [`docs/runbooks/duckdb/evals/50_website_audit.sql`](../runbooks/duckdb/evals/50_website_audit.sql) + sample fixture [`examples/atif/website-audit.atif.json`](../../examples/atif/website-audit.atif.json).

## Operational Value

- **One contract across static and dynamic web stacks:** Static S3/RustFS bundles, Astro SSG/SSR sites, and Cloudflare Workers share the exact same audit runner, evidence schema, and DuckDB queries.
- **Catches silent SEO & discovery regressions before deploy:** Missing `<lastmod>`, broken canonicals, accidental `noindex` leaks, malformed JSON-LD, or drifted `/llms.txt` / `/index.json` fail deterministically in PR validation.
- **Direct lake ingestion:** Every audit emits a self-describing `ATIF-v1.8` document with `release_id`, Lighthouse scores, HAR transfer summaries, and per-page discovery flags ready for longitudinal governance dashboards.

## Release verification experiment

Use the [release identity and evidence layout](../storage.md#release-identity-and-evidence) to compare a preview with production. Record the expected revision before requesting either surface. Verify the public manifest and the actual runtime version independently. A stale pointer, mismatched revision or missing required browser evidence fails verification. Keep the failed attempt and its evidence when retrying.

Run [the website audit tests](../../actions/website-audit/index.test.mjs) and replay [the sample receipt](../../examples/atif/website-audit.atif.json) through the [audit queries](../runbooks/duckdb/evals/50_website_audit.sql). These fixtures exercise the audit format. Only a deployed probe establishes which release served traffic.
