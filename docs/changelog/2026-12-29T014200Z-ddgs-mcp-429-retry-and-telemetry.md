# 2026-12-29T01:42:00Z — Retry MCP-wrapped DDGS 429 rate limits and record search telemetry

- Updated `searchDuckDuckGo` in `actions/agent-cell/index.mjs` to detect transient MCP-wrapped search errors (`429`, `RatelimitException`, `No results found`, timeouts), retry with exponential backoff, and fall through across `["auto", "bing", "duckduckgo"]` backends instead of failing immediately on the first upstream Brave 429.
- Preserved fail-closed behavior for missing config, non-transient MCP errors, and exhausted retries.
- Added `search_telemetry` (`attempts`, `retries`, `rateLimited`, `backendUsed`, `latencyMs`) to the ATIF-v1.8 search step `extra` payload.
- Observability: Loki query `{namespace="ddgs-mcp"} |~ "(?i)error|exception|ratelimit|429|no results|timeout|failed"` on a Grafana Explore instance (e.g., `https://grafana.example.com/explore`).
- Product metrics: N/A (feeds downstream search telemetry analytics).

## Amended: Observability, Annotations & Links

**Observability.** The 24 hours ending 2026-12-29 18:22 UTC contained 264 matching service log lines, including 77 narrower rate-limit mentions. These overlap. Neither counts distinct client attempts or proves retry recovery. Compare like-for-like runs only after terminal results and complete ATIF coverage are available. [Pilot panels 13–14](../usecases/USC-0033-changelog-observability.md) show log volume.

**Product metrics.** Pin one ATIF file per session in a repository-scoped snapshot. [workflow_ledger](../runbooks/duckdb/evals/40_workflows.sql) supplies the session, repository, model and UTC start. Read step extras from the same files because the ledger omits them. Preserve missing telemetry as null. A retry with a selected backend needs a corroborating [client result](../../actions/agent-cell/index.mjs) before counting recovery. Measure Deep Research completion separately by terminal run and fixture or live cohort.

Annotations — `event:research-terminal` is pending. No verified activation receipt or comparison window exists. The repository below is a placeholder. See the [receipt and link contract](../runbooks/grafana/factory-replay.md#annotation-and-metric-projection).

<!-- foundry-annotation {"repo":"example/project","event":"research-terminal","receipt":"pending","outcome":"pending","time":"pending","verified":false,"text":"Research terminal outcome"} -->

```logql
# measure=search-errors datasource=loki panel=foundry-changelog/13
sum(count_over_time({namespace="ddgs-mcp"} |~ "(?i)error|exception|ratelimit|429|no results|timeout|failed" [24h]))
```

```logql
# measure=search-limits datasource=loki panel=foundry-changelog/14
sum(count_over_time({namespace="ddgs-mcp"} |~ "(?i)429|ratelimit" [24h]))
```

```sql
-- measure=search-attempts grain=session-search-step macro=workflow_ledger
WITH steps AS (
  SELECT session_id, unnest(steps) AS step
  FROM read_json('*.atif.json', columns={session_id:'VARCHAR', steps:'JSON[]'})
), searches AS (
  SELECT session_id, step->>'$.step_id' AS step_id, step->'$.extra.search_telemetry' AS t
  FROM steps WHERE json_exists(step, '$.extra.search_telemetry')
)
SELECT l.repo, l.session_id, l.model_name, l.started_at, s.step_id,
       try_cast(s.t->>'$.attempts' AS INTEGER) AS attempts,
       try_cast(s.t->>'$.retries' AS INTEGER) AS retries,
       s.t->>'$.rateLimited' AS rate_limited, s.t->>'$.backendUsed' AS backend
FROM workflow_ledger('*.atif.json') l LEFT JOIN searches s USING (session_id)
```
