# Use Case: Research Paper Persona Panel (`title-only` → `full-paper` → FAQ & HN/Reddit Reactions)

Demonstrates a two-wave Persona Panel reviewing a research write-up (`org/research#47`, `RQ-0047`) using Foundry's reusable [`map-reduce.yaml`](../../../actions/workflows/map-reduce.yaml) primitive and the standardized [`persona-panel-review-v1`](../../../config/persona-panel-review.schema.json) schema:

1. **Wave 1 (`title-only`):** Personas react to *only the Hacker News / Reddit share title* before reading the paper—catching hype, unclear claims, or instant HN skepticism.
2. **Wave 2 (`full-paper`):** The same personas read the full write-up, produce **after-reading comments** contrasting with their title-only reaction, and reduce recurring objections into a publishable **FAQ section** ([`faq.md`](faq.md)) and share copy ([`social-reactions.json`](social-reactions.json)).

`workflow.yaml` **is** the DAG (no redundant `dag.json`).

## Files

- **Workflow (DAG):** [`workflow.yaml`](workflow.yaml)
- **Wave 1 payload (title-only):** [`wave1-title-only.json`](wave1-title-only.json)
- **Wave 2 payload (full paper):** [`wave2-full-paper.json`](wave2-full-paper.json)
- **Generated FAQ output:** [`faq.md`](faq.md)
- **Generated HN/Reddit share copy & before/after reactions:** [`social-reactions.json`](social-reactions.json)
