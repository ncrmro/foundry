# USC-0033: Changelog evidence and dashboard checks

A reviewer can reconstruct a temporary dashboard from a decision record, inspect the measures behind a claim and catch broken layouts before import. This optional local tool requires Node.js 22 or later. It starts no workflow, makes no network requests and executes no queries.

## Reproduce the pilot

Run from the repository root. The order below defines the generated panel numbers. The original image audit has a historical multi-query fence. In amended files, extraction keeps pre-amendment query bodies in `archived` and compiles only the amendments. In other files it checks all supported query fences. With no flags, the command prints the extracted records as JSON.

```sh
set -eu
umask 077
out=$(mktemp -d)
set -- docs/changelog/*033200Z-image* docs/changelog/*200500Z-recon* \
  docs/changelog/*141200Z-pr* docs/changelog/*014200Z-ddgs*
node scripts/changelog-observability.mjs --check \
  --dashboard "$out/pilot.json" --annotations "$out/events.json" "$@"
node scripts/changelog-observability.mjs --eval "$out/pilot.json"
node scripts/changelog-observability.mjs --eval docs/runbooks/grafana/foundry-observability-dashboard.json
pnpm test:changelog
```

[Generated dashboard](../../scripts/changelog-observability.mjs) UID `foundry-changelog` has 15 panels. Panels 1–6 cover write layers and mirror traffic, 7 covers failed Jobs, 8–10 cover compression and gateway traffic, 11–12 cover cutover and reviewer share, and 13–15 cover search logs and ATIF steps. The [reference dashboard](../runbooks/grafana/foundry-observability-dashboard.json) has its own UID and 18 panels. Use the [operator link pattern](../runbooks/grafana/factory-replay.md) with the matching UID, panel and UTC window. Keep deployment links, release receipts and private selectors in the operator register.

## Author and verify

Use one expression per column-one fence tagged `promql`, `logql` (also reads `loki`), `graphql` or `sql`. An optional first line identifies the source panel with `# measure=<id> datasource=<ds> panel=<uid>/<id>` or a SQL grain with `-- measure=<id> grain=<grain> macro=<name>`. In the pilot amendments include the header and at least one annotation record. Keep one complete query per block. The checker catches structural mistakes such as two top-level expressions, multiple SQL statements and missing header fields. It cannot replace a language parser or verify a datasource, entitlement or reported value.

Use a single-line HTML comment beginning with `<!-- foundry-annotation ` followed by a JSON object and a closing ` -->`. See the [pending example](../changelog/2026-12-26T200500Z-reconciler-core-layered-spec.md). Supply repo, event, receipt, outcome, text, time (UTC milliseconds or `pending`) and a verified boolean. Mark verified only after checking the immutable source. A changelog date alone never establishes activation. The four pilot events produce an empty JSON array. Duplicate repository/event/receipt keys collapse within a batch. Conflicting payloads fail. Before posting anything, independently verify records and [check for existing tags](../runbooks/grafana/factory-replay.md#annotation-and-metric-projection).

Keep output under repository access controls. Treat queries as untrusted until reviewed. Import into a disposable Grafana organization with read-only datasource bindings and no conflicting UID. Bind variables to Prometheus, Loki, a configured Infinity GraphQL endpoint or DuckDB as needed. Prepare the [factory macros](../runbooks/duckdb/evals/35_factory.sql) and [workflow ledger](../runbooks/duckdb/evals/40_workflows.sql) with authorized, repository-scoped snapshots. Adapt relative file paths and synthetic cutover parameters in a private copy before use. Never place credentials in an entry. The evaluator checks JSON structure and visualization defaults. Passing does not prove that data exists, a rollout happened or the queries are safe to execute.
