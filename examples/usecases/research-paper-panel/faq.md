# Generated FAQ: RQ-0047 (Action-Truth Evals on Forgejo + RustFS)

*Distilled from Wave 1 (title-only) and Wave 2 (full-paper) persona panel objections.*

### Q: Why not just run evals in a Python script instead of Forgejo Actions?
A local script hides runner isolation, secret boundaries, and audit history. Running each model cell inside a Forgejo Actions matrix (`map-reduce.yaml`) gives every trial an immutable run log, issue anchor (`EV-NNNN`), and `CODEOWNERS`-gated promotion path.

### Q: Why store uncompressed JSON traces in S3 instead of gzip?
DuckDB `httpfs` reads uncompressed `ATIF-v1.8` directly over S3 with zero decompression flags, while ZFS handles on-disk compression transparently and the HTTP edge handles `zstd`/`br` in transit.

### Q: Are the published numbers statistically significant?
Single-trial (`n=1`) runs in Foundry are labeled explicitly as harness pilots. Multi-trial (`n >= 10`) randomized runs and confidence intervals live in downstream `evals` repositories.
