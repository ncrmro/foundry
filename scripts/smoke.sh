#!/usr/bin/env bash
set -euo pipefail

# Cold-start end-to-end smoke test:
#   1. Tears down Compose volumes (`down -v`) and wipes `.local/dev-auth.env`
#   2. Bootstraps Forgejo + Actions runner + pass-1 declarative reconciliation
#   3. Verifies pass-2 idempotency (audit exits 0)
#   4. Injects branch-protection drift, verifies audit exits 2, reconciles, verifies audit exits 0
#   5. Runs Playwright E2E with native release evidence (`E2E_EVIDENCE=1`)

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

echo "==> 1. Tearing down local Compose volumes for clean cold start..."
docker compose -f deploy/compose/compose.yaml down -v --remove-orphans
rm -f .local/dev-auth.env .local/storage-state.json

echo "==> 2. Bootstrapping fresh stack..."
./deploy/compose/bootstrap.mjs
# shellcheck disable=SC1091
source .local/dev-auth.env

echo "==> 3. Verifying pass-2 idempotency (audit must exit 0)..."
node scripts/reconcile-repos.mjs --spec config/repos.json --mode audit

echo "==> 4. Verifying live drift detection (audit must exit 2) and remediation..."
curl -fsS -X PATCH -H "Authorization: token ${FORGEJO_TOKEN}" -H "Content-Type: application/json" \
  -d '{"required_approvals": 0}' \
  "${FORGEJO_URL}/api/v1/repos/${FORGEJO_ADMIN_USER}/wiki/branch_protections/main" >/dev/null

set +e
node scripts/reconcile-repos.mjs --spec config/repos.json --mode audit
AUDIT_RC=$?
set -e
if [[ "$AUDIT_RC" != "2" ]]; then
  echo "ERROR: Expected --mode audit to exit 2 on drift, got ${AUDIT_RC}" >&2
  exit 1
fi

node scripts/reconcile-repos.mjs --spec config/repos.json --mode reconcile
node scripts/reconcile-repos.mjs --spec config/repos.json --mode audit

echo "==> 5. Running Playwright E2E with native release evidence..."
E2E_EVIDENCE=1 pnpm test:e2e
