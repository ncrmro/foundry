# 2026-12-29T185000Z — Dual-vantage website-audit verification, `/version.json` SHA gate, and Prometheus metrics

- Added host-agnostic `vantage` and `vantage_host` tagging to `actions/website-audit` (`index.mjs`, `action.yml`).
- Added fail-closed `expected_release_id` verification against `/version.json` (`release_id` or `commit_sha`), recording `status: "unverified"` (`matched: null`) when no expected release is provided so `web_release_version_match` is never falsely emitted.
- Preserved complete normalized `sitemap_xml.urls` sets in `discovery-audit.json` and `atif.json`, and added `compareVantageAudits()` plus `actions/website-audit/compare-vantages.mjs` (`--primary` / `--secondary`) enforcing distinct independent vantages/sessions, both individual audit passes, non-null `/version.json` release parity, complete `sitemap_xml.urls` set parity (failing closed if absent/incomplete), page HTTP status parity, and side-by-side Lighthouse deltas.
- Added Prometheus exposition output (`metrics.prom`) with `web_surface_audit_check_status`, `web_release_version_match` (only when verified), and `web_lighthouse_score` sliced by `vantage`.

Observability: Emits Prometheus exposition metrics `web_surface_audit_check_status{org,site,env,vantage,check}`, `web_release_version_match{org,site,env,vantage}`, and `web_lighthouse_score{org,site,env,vantage,route,category}` in `metrics.prom` for downstream Grafana/Mimir ingestion.
Product metrics: N/A
