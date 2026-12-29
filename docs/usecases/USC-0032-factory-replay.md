# USC-0032: Measure a factory cutover

A maintainer captures an interval before a policy change and an equal interval after verified activation.
Run the [private replay procedure](../runbooks/grafana/factory-replay.md) with read-only access, then compare
native review share, first-verdict latency, recovery and cache reuse in [DuckDB](../runbooks/duckdb/evals/35_factory.sql).
Keep source IDs, actors and payloads in private per-forge staging. Never publish raw events under Pages.
The optional Grafana projection accepts only trusted transition receipts. It makes a change in queue
pressure or review mix traceable to an activation time without treating it as proof of causality.
