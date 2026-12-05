#!/usr/bin/env bash
# One-shot local bring-up for the mcp-verify-vault stack.
#
# What this does:
#   1. docker compose up -d   (Postgres + Vault Enterprise dev mode)
#   2. waits for Postgres healthcheck
#   3. waits for Vault to respond
#   4. runs the IBM Verify bootstrap (infra/verify, npm run bootstrap). It
#      needs the Vault container up because it writes client secrets to KV,
#      and it writes infra/verify/verify-output.json, which step 5 reads.
#   5. runs infra/vault/bootstrap-vault.sh (database roles, OAuth resource
#      server profile, policies, entities, Agent Registry, service token)
#
# What this does NOT do:
#   - write your Verify admin credentials to Vault KV (docs/verify-setup.md)
#   - the MCP server start (cd mcp-server && npm run dev)
#   - the agent start (cd agent && uvicorn healthcare_agent.main:app --host 127.0.0.1 --port 8080)
# Those are customer-driven (each server runs in its own foreground terminal).

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${REPO_ROOT}/infra"

if [ ! -f .env ]; then
  echo "[bootstrap-all] Creating infra/.env from .env.example (using local-dev defaults)"
  cp .env.example .env
fi

# ── 1. Compose up ────────────────────────────────────────────────────────────
echo "[bootstrap-all] Starting Postgres + Vault Enterprise dev containers..."
docker compose up -d

# ── 2. Wait for Postgres healthcheck ─────────────────────────────────────────
echo -n "[bootstrap-all] Waiting for Postgres "
for _ in {1..30}; do
  if docker inspect --format='{{.State.Health.Status}}' vva-postgres 2>/dev/null | grep -q healthy; then
    echo " ready"
    break
  fi
  echo -n "."
  sleep 1
done

# ── 3. Wait for Vault ───────────────────────────────────────────────────────
echo -n "[bootstrap-all] Waiting for Vault "
for _ in {1..30}; do
  if curl -s http://127.0.0.1:8200/v1/sys/health 2>/dev/null | grep -q '"initialized":true'; then
    echo " ready"
    break
  fi
  echo -n "."
  sleep 1
done

# ── 4. Verify bootstrap (writes KV secrets + verify-output.json) ───────────
if [ -z "${VERIFY_TENANT_HOST:-}" ]; then
  # Fall back to infra/.env, where docs/vault-setup.md tells you to set it.
  VERIFY_TENANT_HOST="$(grep -E '^VERIFY_TENANT_HOST=' .env 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
fi
if [ -z "${VERIFY_TENANT_HOST:-}" ] || [ "${VERIFY_TENANT_HOST}" = "<tenant>.verify.ibm.com" ]; then
  echo ""
  echo "[bootstrap-all] VERIFY_TENANT_HOST is not set (shell or infra/.env)."
  echo "Set it in infra/.env, e.g. VERIFY_TENANT_HOST=<your-tenant>.verify.ibm.com, then re-run."
  exit 1
fi
export VERIFY_TENANT_HOST

if [ ! -f "${REPO_ROOT}/infra/verify/.env" ]; then
  echo ""
  echo "[bootstrap-all] infra/verify/.env does not exist yet."
  echo "Follow docs/verify-setup.md: put the Verify admin client credentials in Vault KV,"
  echo "copy infra/verify/.env.example to infra/verify/.env, set VERIFY_TENANT_HOST and"
  echo "VERIFY_CLINICIAN_USERNAMES, then re-run this script."
  echo "(The Postgres + Vault containers are still running.)"
  exit 1
fi

echo "[bootstrap-all] Bootstrapping IBM Verify (apps, policy, attribute, verify-output.json)..."
(
  cd "${REPO_ROOT}/infra/verify"
  [ -d node_modules ] || npm install
  npm run bootstrap
)

# ── 5. Vault bootstrap ──────────────────────────────────────────────────────
echo "[bootstrap-all] Bootstrapping Vault (database roles, OAuth profile, identities, Agent Registry)..."
bash "${REPO_ROOT}/infra/vault/bootstrap-vault.sh"

echo ""
echo "[bootstrap-all] Done. Next steps:"
echo "  1. Publish the HealthcareStepUp access policy in the Verify Admin UI (see the Verify bootstrap output)"
echo "  2. Copy the client ids from infra/verify/verify-output.json and the Vault token above into mcp-server/.env"
echo "  3. cd mcp-server && npm install && npm run dev"
echo "  4. cd agent && python3 -m venv .venv && source .venv/bin/activate && pip install -e ."
echo "  5. cd agent && cp .env.example .env  # set ANTHROPIC_API_KEY"
echo "  6. cd agent && uvicorn healthcare_agent.main:app --host 127.0.0.1 --port 8080"
echo ""
echo "Then run scripts/smoke-test.sh with a clinician access token."
