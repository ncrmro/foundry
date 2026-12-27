# Website Evidence Audit (`USC-0028`)

This self-contained example extends [`pr-preview-screenshots`](../pr-preview-screenshots/README.md) (`USC-0024`) with Foundry's standardized Playwright, Lighthouse, Sitemap/Discovery, and uncompressed `ATIF-v1.8` evidence bundle (`actions/website-audit`).

It supports both deployment models with one workflow contract:

1. **Static S3 / RustFS Preview Bundles:** Publish `dist/` via `actions/pages-publish` and audit the live preview URL, or pass `source_dir: dist` directly for a hermetic local check.
2. **Astro / Cloudflare Worker Deployments:** Audit a live Cloudflare preview/production URL (`target_url`) or launch a local preview server (`start_command: "pnpm preview --host 127.0.0.1 --port 4321"` / `"npx wrangler dev --port 4321"`).

## Included Fixture (`site/`)

The `site/` directory provides a minimal, single-source-compliant website fixture with:

- `index.html` and `about/index.html` (`<link rel="canonical">`, OpenGraph `og:*`, JSON-LD `application/ld+json`)
- `robots.txt` (`Sitemap:` directive + wildcard rules)
- `sitemap.xml` (valid XML `<urlset>` with ISO-8601 `<lastmod>`)
- `rss.xml`, `llms.txt`, `index.json`, and `version.json`

## Local Verification

Run the offline `nektos/act` smoke test (serves `site/`, validates discovery endpoints, and verifies the emitted `ATIF-v1.8` JSON):

```bash
pnpm act:website-audit
```

Run the action unit tests directly:

```bash
node --test actions/website-audit/index.test.mjs
```

Query the emitted `ATIF-v1.8` evidence directly with DuckDB:

```sql
.read docs/runbooks/duckdb/evals/50_website_audit.sql
SELECT * FROM website_audit_runs('.act-out/website-audit/atif.json');
SELECT * FROM website_audit_pages('.act-out/website-audit/atif.json');
```
