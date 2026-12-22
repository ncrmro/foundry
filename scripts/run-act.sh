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
  persona-marketing)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/marketing-map-reduce.yaml"
    VALIDATE_FILES=(".act-out/persona-marketing/oracle/dag.json" ".act-out/persona-marketing/oracle/atif.json")
    ;;
  persona-marketing-nop)
    EVENT_NAME="workflow_dispatch"
    WORKFLOW_FILE="actions/workflows/marketing-map-reduce.yaml"
    VALIDATE_FILES=(".act-out/persona-marketing/nop/dag.json" ".act-out/persona-marketing/nop/atif.json")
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
"${ACT_CMD[@]}" "$EVENT_NAME" \
  -W "$WORKFLOW_FILE" \
  -e "$EVENT_FILE" \
  -P self-hosted=-self-hosted \
  --env "ACT_OUT_DIR=${REPO_ROOT}/.act-out" \
  --env "REPO_ROOT=${REPO_ROOT}" \
  --action-offline-mode

echo "==> Validating emitted ATIF-v1.8 / eval-dag-v1 artifacts..."
node scripts/validate-atif.mjs "${VALIDATE_FILES[@]}"
