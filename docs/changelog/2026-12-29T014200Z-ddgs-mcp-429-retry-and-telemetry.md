# 2026-12-29T01:42:00Z — Retry MCP-wrapped DDGS 429 rate limits and record search telemetry

- Updated `searchDuckDuckGo` in `actions/agent-cell/index.mjs` to detect transient MCP-wrapped search errors (`429`, `RatelimitException`, `No results found`, timeouts), retry with exponential backoff, and fall through across `["auto", "bing", "duckduckgo"]` backends instead of failing immediately on the first upstream Brave 429.
- Preserved fail-closed behavior for missing config, non-transient MCP errors, and exhausted retries.
- Added `search_telemetry` (`attempts`, `retries`, `rateLimited`, `backendUsed`, `latencyMs`) to the ATIF-v1.8 search step `extra` payload.
- Observability: Loki query `{namespace="ddgs-mcp"} |~ "(?i)error|exception|ratelimit|429|no results|timeout|failed"` on a Grafana Explore instance (e.g., `https://grafana.example.com/explore`).
- Product metrics: N/A (feeds downstream search telemetry analytics).
