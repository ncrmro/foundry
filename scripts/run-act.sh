#!/usr/bin/env bash
set -euo pipefail

# Hermetic local dev loop for Foundry Agent Actions workflows via nektos/act:
#   - Runs workflows offline (`-P self-hosted=-self-hosted --action-offline-mode`)
#   - Validates emitted `dag.json` (eval-dag-v1), `atif.json` (ATIF-v1.8),
#     `conclusion.json` (foundry-map-reduce-conclusion-v1), and `pull-request.json`
#
# Usage:
#   ./scripts/run-act.sh deep-research
#   ./scripts/run-act.sh contemporary-research
#   ./scripts/run-act.sh code-reaper
#   ./scripts/run-act.sh workshop-release
#   ./scripts/run-act.sh marketing-release
#   ./scripts/run-act.sh map-reduce
#   ./scripts/run-act.sh agent
#   ./scripts/run-act.sh persona-review-panel
#   ./scripts/run-act.sh adversarial-research-eval
#   ./scripts/run-act.sh pr-schema-multi-harness

FLOW="${1:-deep-research}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

EVENT_FILE="examples/act-events/${FLOW}.json"
SCHEMA_VALIDATE_FILES=()
case "$FLOW" in
  deep-research|contemporary-research)
    EVENT_NAME="issues"
    WORKFLOW_FILE="actions/workflows/research-dag.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/dag.json" ".act-out/${FLOW}/evidence/atif.json")
    ;;
  code-reaper)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/code-reaper.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  workshop-release)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/workshop-release.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  marketing-release)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/marketing-release.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  release-images-bom)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/release-images-bom.yaml"
    VALIDATE_FILES=()
    ;;
  k3s-oidc-deploy)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/k3s-oidc-deploy.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  map-reduce)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/map-reduce.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    SCHEMA_VALIDATE_FILES=(".act-out/${FLOW}/conclusion.json")
    ;;
  persona-review-panel)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/persona-review-panel.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    SCHEMA_VALIDATE_FILES=(".act-out/${FLOW}/conclusion.json")
    ;;
  adversarial-research-eval)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/adversarial-research-eval.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    SCHEMA_VALIDATE_FILES=(".act-out/${FLOW}/conclusion.json")
    ;;
  pr-schema-multi-harness)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/pr-schema-multi-harness.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    SCHEMA_VALIDATE_FILES=(".act-out/${FLOW}/conclusion.json" ".act-out/${FLOW}/pull-request.json")
    ;;
  agent)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/agent.yaml"
    VALIDATE_FILES=()
    ;;
  pr-policy-gate)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/pr-policy-gate.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  approved-research)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/approved-research.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    SCHEMA_VALIDATE_FILES=(".act-out/${FLOW}/conclusion.json")
    ;;
  issue-preflight)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/${FLOW}.yaml"
    VALIDATE_FILES=()
    ;;
  agent-intake)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/agent-intake.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  leader-dispatch)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/leader-dispatch.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  pages-publish)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/pages-publish.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  website-audit)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/website-audit.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  adversarial-review)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/adversarial-review.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json" ".act-out/${FLOW}/dag.json")
    ;;
  persona-panel)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/persona-panel.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  signed-gitops-verify)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/signed-gitops-verify.yaml"
    VALIDATE_FILES=(".act-out/${FLOW}/atif.json")
    ;;
  *)
    echo "ERROR: Unknown flow '${FLOW}'." >&2
    exit 1
    ;;
esac

rm -rf ".act-out/${FLOW}"

ACT_CMD=(act)
if ! command -v act >/dev/null 2>&1; then
  ACT_CMD=(nix run nixpkgs#act --)
fi

sanitize_map_reduce_for_act() {
  mkdir -p ".act-out/.workflows"
  # act rejects Forgejo-only `enable-openid-connect:`, expects a static integer for
  # `strategy.max-parallel`, and resolves remote `upload-artifact` even when skipped.
  sed \
    -e '/^      - name: Fetch Foundry actions$/,/^        run: git clone /d' \
    -e 's|uses: \./\.foundry/actions/\(.*\)$|uses: ncrmro/foundry/actions/\1@main|' \
    -e '/^[[:space:]]*enable-openid-connect:/d' \
    -e 's/max-parallel: .*fromJSON(needs.plan.outputs.max_parallel.*$/max-parallel: 4/g' \
    -e '/^      - name: Upload conclusion artifact$/,/^          if-no-files-found: error$/d' \
    ".forgejo/workflows/map-reduce.yaml" > ".act-out/.workflows/map-reduce.yaml"
}

echo "==> Running ${WORKFLOW_FILE} locally via nektos/act (event=${EVENT_NAME}, flow=${FLOW})..."
ACT_WORKFLOW_FILE="$WORKFLOW_FILE"
if [ "$FLOW" = "pr-policy-gate" ]; then
  # act resolves remote actions even when skipped. Use the local checkout offline.
  mkdir -p ".act-out/.workflows"
  ACT_WORKFLOW_FILE=".act-out/.workflows/pr-policy-gate.yaml"
  sed '/^      - uses: https:.*actions\/checkout@/,/^          persist-credentials: false$/d' "$WORKFLOW_FILE" > "$ACT_WORKFLOW_FILE"
elif [ "$FLOW" = "map-reduce" ]; then
  sanitize_map_reduce_for_act
  ACT_WORKFLOW_FILE=".act-out/.workflows/map-reduce.yaml"
elif grep -qE 'uses: (ncrmro/foundry/\.forgejo/workflows/map-reduce\.yaml@main|\./\.forgejo/workflows/map-reduce\.yaml)' "$WORKFLOW_FILE"; then
  sanitize_map_reduce_for_act
  ACT_WORKFLOW_FILE=".act-out/.workflows/$(basename "$WORKFLOW_FILE")"
  sed \
    -e '/^[[:space:]]*enable-openid-connect:/d' \
    -e 's|uses: ncrmro/foundry/\.forgejo/workflows/map-reduce\.yaml@main|uses: ./.act-out/.workflows/map-reduce.yaml|g' \
    -e 's|uses: \./\.forgejo/workflows/map-reduce\.yaml|uses: ./.act-out/.workflows/map-reduce.yaml|g' \
    -e '/^      - name: Download .* artifact$/,/^          path: /d' \
    "$WORKFLOW_FILE" > "$ACT_WORKFLOW_FILE"
elif grep -qE 'uses: https://github.com/|enable-openid-connect:' "$WORKFLOW_FILE"; then
  mkdir -p ".act-out/.workflows"
  ACT_WORKFLOW_FILE=".act-out/.workflows/$(basename "$WORKFLOW_FILE")"
  sed \
    -e '/^      - name: Fetch Foundry actions$/,/^        run: git clone /d' \
    -e 's|uses: \./\.foundry/actions/\(.*\)$|uses: ncrmro/foundry/actions/\1@main|' \
    -e 's|uses: https://github.com/|uses: |g' \
    -e '/^[[:space:]]*enable-openid-connect:/d' \
    -e '/^      - name: Upload .* artifact$/,/^          if-no-files-found: error$/d' \
    -e '/^      - name: Download .* artifact$/,/^          path: /d' \
    "$WORKFLOW_FILE" > "$ACT_WORKFLOW_FILE"
fi

"${ACT_CMD[@]}" "$EVENT_NAME" \
  -W "$ACT_WORKFLOW_FILE" \
  -e "$EVENT_FILE" \
  -P self-hosted=-self-hosted \
  --var CI_RUNNER=self-hosted \
  --local-repository "ncrmro/foundry@main=${REPO_ROOT}" \
  --env "FOUNDRY_REPO_ROOT=${REPO_ROOT}" \
  --env "ACT_OUT_DIR=${REPO_ROOT}/.act-out" \
  --env "REJECT_PACKET=${REJECT_PACKET:-false}" \
  --env "ACT_FLOW_NAME=${FLOW}" \
  --action-offline-mode

if [ "${#VALIDATE_FILES[@]}" -gt 0 ]; then
  echo "==> Validating emitted ATIF-v1.8 / eval-dag-v1 artifacts..."
  node scripts/validate-atif.mjs "${VALIDATE_FILES[@]}"
  if [ "${#SCHEMA_VALIDATE_FILES[@]}" -gt 0 ]; then
    echo "==> Validating emitted strict JSON-schema payloads..."
    node scripts/validate-agent-schemas.mjs "${SCHEMA_VALIDATE_FILES[@]}"
  fi
elif [ "$FLOW" = "issue-preflight" ]; then
  echo "Verified preflight fixtures"
elif [ "$FLOW" = "agent" ]; then
  echo "==> Verifying emitted agent-cell ATIF-v1.8 trajectory and JSON-schema output..."
  node scripts/validate-atif.mjs ".act-out/1/cells/cell-agent-1.atif.json"
  node scripts/validate-agent-schemas.mjs ".act-out/1/cells/cell-agent-1.output.json"
  echo "OK: .act-out/1/cells/cell-agent-1.{atif,output}.json verified."
else
  echo "==> Verifying emitted BOM artifact..."
  test -s ".act-out/${FLOW}/foundry-images-bom.json"
  test -s ".act-out/${FLOW}/foundry-images-bom.json.sha256"
  echo "OK: .act-out/${FLOW}/foundry-images-bom.json verified."
fi
