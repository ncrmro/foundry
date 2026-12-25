#!/usr/bin/env bash
set -euo pipefail

# Hermetic local dev loop for Foundry Agent Actions workflows via nektos/act:
#   - Runs workflows offline (`-P self-hosted=-self-hosted --action-offline-mode`)
#   - Validates emitted `dag.json` (eval-dag-v1) and `atif.json` (ATIF-v1.8)
#
# Usage:
#   ./scripts/run-act.sh deep-research
#   ./scripts/run-act.sh contemporary-research
#   ./scripts/run-act.sh code-reaper
#   ./scripts/run-act.sh workshop-release
#   ./scripts/run-act.sh marketing-release

FLOW="${1:-deep-research}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

EVENT_FILE="examples/act-events/${FLOW}.json"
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

echo "==> Running ${WORKFLOW_FILE} locally via nektos/act (event=${EVENT_NAME}, flow=${FLOW})..."
ACT_WORKFLOW_FILE="$WORKFLOW_FILE"
if [ "$FLOW" = "pr-policy-gate" ]; then
  # act resolves remote actions even when skipped. Use the local checkout offline.
  mkdir -p ".act-out/.workflows"
  ACT_WORKFLOW_FILE=".act-out/.workflows/pr-policy-gate.yaml"
  sed '/^      - uses: https:.*actions\/checkout@/,/^          persist-credentials: false$/d' "$WORKFLOW_FILE" > "$ACT_WORKFLOW_FILE"
elif grep -qE 'uses: https://github.com/|enable-openid-connect:' "$WORKFLOW_FILE"; then
  mkdir -p ".act-out/.workflows"
  ACT_WORKFLOW_FILE=".act-out/.workflows/$(basename "$WORKFLOW_FILE")"
  sed -e 's|uses: https://github.com/|uses: |g' -e '/^[[:space:]]*enable-openid-connect:/d' "$WORKFLOW_FILE" > "$ACT_WORKFLOW_FILE"
fi
"${ACT_CMD[@]}" "$EVENT_NAME" \
  -W "$ACT_WORKFLOW_FILE" \
  -e "$EVENT_FILE" \
  -P self-hosted=-self-hosted \
  --var CI_RUNNER=self-hosted \
  --local-repository "ncrmro/foundry@main=${REPO_ROOT}" \
  --env "FOUNDRY_REPO_ROOT=${REPO_ROOT}" \
  --env "ACT_OUT_DIR=${REPO_ROOT}/.act-out" \
  --action-offline-mode

if [ "${#VALIDATE_FILES[@]}" -gt 0 ]; then
  echo "==> Validating emitted ATIF-v1.8 / eval-dag-v1 artifacts..."
  node scripts/validate-atif.mjs "${VALIDATE_FILES[@]}"
elif [ "$FLOW" = "agent" ]; then
  echo "==> Verifying emitted agent-cell ATIF-v1.8 trajectory..."
  node scripts/validate-atif.mjs ".act-out/1/cells/cell-agent-1.atif.json"
  echo "OK: .act-out/1/cells/cell-agent-1.atif.json verified."
else
  echo "==> Verifying emitted BOM artifact..."
  test -s ".act-out/${FLOW}/foundry-images-bom.json"
  test -s ".act-out/${FLOW}/foundry-images-bom.json.sha256"
  echo "OK: .act-out/${FLOW}/foundry-images-bom.json verified."
fi
