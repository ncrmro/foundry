# 2026-12-27T02:30:00Z — USC-0028 Standardized Website Audit & Playwright Evidence Bundle

## Context

`USC-0024` established ephemeral static PR previews and basic screenshot capture via `actions/pages-publish`, but downstream website repositories lacked a single reusable contract for Playwright HAR capture, Lighthouse scoring, full sitemap/discovery auditing (`robots.txt`, `sitemap.xml` with `<lastmod>`, `<link rel="canonical">`, `noindex`/`X-Robots-Tag`, `rss.xml`, OpenGraph, JSON-LD, `/llms.txt`, `/index.json`), and DuckDB-queryable `ATIF-v1.8` summaries across both static S3/RustFS previews and Astro / Cloudflare Worker targets.

## Decision

- Allocated `USC-0028` (next unused ID after `USC-0027` on `forgejo/main`).
- Implemented reusable composite action `actions/website-audit` (zero external dependencies for discovery & ATIF; optional dynamic Playwright `{ mode: "minimal", content: "omit" }` HAR + screenshot capture and Lighthouse JSON/HTML scoring).
- Added canonical reusable workflow `docs/runbooks/k8s/base/files/website-audit.yaml`, Forgejo 17 mirror `.forgejo/workflows/website-audit.yaml` (verified via `scripts/check-workflows.mjs`), `act` symlink `actions/workflows/website-audit.yaml`, starter template `templates/workflows/website-audit.yaml`, self-contained example `examples/usecases/website-evidence-audit/`, and DuckDB `httpfs` macros `docs/runbooks/duckdb/evals/50_website_audit.sql`.

## Trade-offs

- Playwright and Lighthouse default to `auto` mode so lightweight runners and offline `act` runs still execute full discovery and `ATIF-v1.8` gates without pulling Chromium, while browser-enabled CI runners can set `run_playwright: required` and `run_lighthouse: required` to enforce visual/performance regressions fail-closed.
- `actions/website-audit` deliberately composes with `actions/pages-publish` rather than re-implementing S3/OIDC upload logic, preserving a single upload/delete security boundary.
