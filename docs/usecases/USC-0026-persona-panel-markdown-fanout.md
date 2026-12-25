# USC-0026: Markdown-to-Manifest Parallel Persona Panel

## Trigger & Flow

1. A repository defines its reviewer personas in plain Markdown (`docs/personas.md`) using `## <Title> (\`<slug>\`)` headings (unique lowercase slugs) and a short criteria paragraph per persona.
2. `workflow_dispatch` triggers [`persona-panel.yaml`](../runbooks/k8s/base/files/persona-panel.yaml) (locally via `pnpm act:persona-panel`, writing outputs to `.act-out/persona-panel/`).
3. **`plan` job:** A low-code inline Node step parses `docs/personas.md` and `inputs.harnesses` (`http`, `pi`, `claude`, `codex`, `agy`; default `http`, fixture `pi,claude`) into `manifest.json`, rejecting empty or duplicate slugs, and exports `personas_json` and `harnesses_json`.
4. **`review` matrix job (`fail-fast: false`):** Uses `strategy.matrix` over `persona × harness` and delegates each parallel cell to [`actions/agent-cell`](../../actions/agent-cell/action.yml) (running live against the AI Gateway when configured, or validating CLI harness commands in offline `DRY_RUN` mode under `nektos/act`).
5. **`synthesize` job:** Reduces all parallel `agent-cell` `ATIF-v1.8` receipts into `summary.json` and `atif.json` (recording both `persona_count` and `cell_count`).

## Storage & Security Boundaries

- **Single source of truth:** `docs/personas.md` is human-readable prose and machine-parsed workflow input — no duplicate JSON matrix to drift out of sync.
- **No private identifiers:** `docs/personas.md` and emitted artifacts use generic model/repo identifiers only.
- **Offline deterministic verification:** When `OPENAI_API_KEY` and `OPENAI_BASE_URL` are unset (e.g., under `nektos/act`), each cell emits a deterministic `offline-act-stub` record so CI verifies the Markdown parser, matrix fan-out, and `ATIF-v1.8` synthesis without external network calls.

## Operational Value

- Adding or editing a reviewer persona is a one-paragraph Markdown edit in `docs/personas.md` — no workflow YAML edits required.
- Demonstrates Foundry's lowest-common-denominator `fromJSON(...)` dynamic matrix fan-out pattern locally via `nektos/act`.
