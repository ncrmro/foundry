# Standardized Static S3 Eval Report Template

[`index.html`](index.html) is a single, XSS-safe static HTML template (using DOM `textContent`, zero `innerHTML`) designed to sit directly in RustFS `pages/<owner>/<repo>/evals/EV-NNNN/index.html` alongside DuckDB's JSON output:

```text
s3://foundry/pages/<owner>/<repo>/evals/EV-NNNN/
├── index.html     # copied untouched from examples/eval-report/index.html
├── meta.json      # eval_id, mode ("fixture" | "live"), skill path, prompt
└── EV-NNNN.json   # written directly by DuckDB: COPY (SELECT * FROM ablation_lift(...)) TO 's3://...' (FORMAT JSON, ARRAY true)
```

Because `index.html` is static and reads `?data=EV-NNNN.json` client-side, neither agents nor Playwright tests generate bespoke HTML—when DuckDB refreshes `EV-NNNN.json` after a new model wave, the review page updates automatically.
