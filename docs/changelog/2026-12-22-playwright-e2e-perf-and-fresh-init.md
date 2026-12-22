# 2026-12-22 — Playwright E2E Performance, HAR Optimization, and Fresh-Init Orchestration

## Summary

Optimized the Foundry Playwright E2E suite for fast dev-loop iteration while adding Playwright-driven environment orchestration (`warm`, `reset-repos`, `fresh`), boxed POM domain steps, append-only timing telemetry (`e2e/evidence/metrics.jsonl`), and a full diagnostic profile (CDP memory snapshots, Lighthouse audits, and container RSS stats).

## Key Changes

1. **HAR `content: "embed"` → `content: "omit"` (`e2e/src/evidence.ts`)**
   - Previously, `recordHar: { mode: "full", content: "embed" }` base64-embedded every Forgejo JS/CSS/font bundle into each spec's `.har` file (~16 MB per spec), forcing `sanitizeAndSummarizeHar()` to parse and re-serialize ~32 MB of JSON per run.
   - Switching to `content: "omit"` preserves all request/response URLs, HTTP statuses, headers (with `Cookie`, `Set-Cookie`, `Authorization`, and `X-Local-Autologin-*` redacted), and `timings.wait` (TTFB) while cutting HAR disk footprint by **98.3%**.

2. **Split Run Profiles (`fast` / `evidence` / `diagnostic`)**
   - `pnpm test:e2e` (`fast`, default): skips video encoding, full-page screenshots, and HAR capture; retains `trace: "on-first-retry"`.
   - `pnpm test:e2e:evidence` (`E2E_EVIDENCE=1`): captures numbered milestone screenshots, WebM videos, sanitized `content: "omit"` HARs, traces, and `manifest.json`.
   - `pnpm test:e2e:diagnostic` (`E2E_DIAGNOSTIC=1 E2E_EVIDENCE=1`): adds CDP heap/DOM snapshots (`diagnostic.memory-snapshot`), desktop Lighthouse audits (`diagnostic.lighthouse-audit` → `lighthouse/<slug>.{json,html}`), and `docker stats --no-stream` container RSS telemetry.

3. **Eliminated Redundant Navigations & Boxed POM Steps (`e2e/src/pom/forgejo.page.ts`, `e2e/tests/stack.setup.ts`)**
   - Moved global stack checks (`stack.clean-port-spoof-blocked`, `stack.runner-online`) into a Playwright `setup` project (`dependencies: ["setup"]`) so they run once per suite instead of once per repo spec.
   - Verified the Actions tab during `repo.verify`, removing a redundant `gotoRepo()` inside `verifyActions()`.
   - Wrapped every shared POM workflow in `test.step("<domain.key>", ..., { box: true })` with stable keys (`repo.verify`, `codeowners.verify`, `branch-protection.verify`, `issue.open-template`, `issue.fill-and-submit`, `actions.verify`).

4. **Playwright-Driven 3-Tier Setup & Unified Metrics (`e2e/src/global-setup.ts`, `e2e/src/metrics-reporter.ts`)**
   - `warm`: preflight `reconcile-repos.py --mode audit` against the running stack.
   - `reset-repos` (`pnpm test:e2e:reset`): deletes `wiki` and `research`, runs `reconcile-repos.py` pass 1 (create) + pass 2 (`audit`), then runs Playwright.
   - `fresh` (`pnpm test:e2e:fresh`): runs `docker compose down -v`, `deploy/compose/bootstrap.sh` (emitting `.local/bootstrap-timings.json`), pass-2 idempotency (`drift_count=0`), live drift injection + `--mode audit` (exit `2`) + remediation, then Playwright with full evidence.

## Before / After Measurements

Measured locally on the same workstation against Forgejo `17.0.2` + Nginx `1.27-alpine` + rootless `forgejo-runner 13.0.0`:

| Metric | Before (`content: "embed"`, always-on evidence) | After (`fast` dev loop) | After (`evidence`, `content: "omit"`) | Delta |
|---|---:|---:|---:|---|
| HAR file size (`wiki.har` / `research.har`) | `16 MB` / `16 MB` | `0 B` (skipped) | `272 KB` / `273 KB` | **-98.3% HAR size** |
| `wiki.spec.ts` duration | `2,900 ms` | `1,234 ms` | `2,683 ms` | **-57.4% (2.35× faster dev loop)** |
| `research.spec.ts` duration | `3,000 ms` | `1,324 ms` | `2,786 ms` | **-55.9% (2.27× faster dev loop)** |
| Global stack checks (`stack.setup.ts`) | Duplicated per spec | `306 ms` (once) | `495–509 ms` (once) | Runs once via project dependency |
| Forgejo HAR TTFB (`p50` / `p95`) | Not measured | N/A (`fast`) | `0.81 ms` / `32.9–46.8 ms` | Surfaced automatically per run |

### Full Mode & Diagnostic Matrix (After)

| Command | `initMode` | `profile` | Init / Setup | Playwright Wall | Total E2E | Key Telemetry |
|---|---|---|---:|---:|---:|---|
| `pnpm test:e2e` | `warm` | `fast` | `228 ms` | `3,734 ms` | `3,962 ms` | Step deltas in terminal + `metrics.jsonl` |
| `pnpm test:e2e:evidence` | `warm` | `evidence` | `214 ms` | `5,395 ms` | `5,609 ms` | 272 KB sanitized HARs, videos, traces, screenshots, `manifest.json` |
| `pnpm test:e2e:diagnostic` | `warm` | `diagnostic` | `224 ms` | `14,260 ms` | `14,484 ms` | Heap `23–29 MB`, Lighthouse `perf=72 a11y=78 bp=100 seo=92 cls=0`, Forgejo RSS `177 MB` |
| `pnpm test:e2e:reset` | `reset-repos` | `fast` | `2,442 ms` | `3,907 ms` | `6,349 ms` | Deletes & re-provisions repos + pass-2 audit |
| `pnpm test:e2e:fresh` | `fresh` | `evidence` | `13,566 ms` | `5,365 ms` | `18,931 ms` | Full `down -v` → `bootstrap.sh` → idempotency → drift test → evidence E2E |
