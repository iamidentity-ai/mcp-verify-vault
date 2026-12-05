#!/usr/bin/env bash
# Bootstrap Vault Enterprise (dev mode) for the mcp-verify-vault cookbook.
# Idempotent: run as many times as you like.
#
# Pre-requisites:
#   - `docker compose up -d` is already running (Postgres + Vault Enterprise).
#   - Vault is Enterprise 2.1.1 or later (VAULT_LICENSE set in infra/.env).
#   - The Verify bootstrap (cd infra/verify && npm run bootstrap) has run, so
#     infra/verify/verify-output.json holds the agent subject and the
#     clinician user ids. VAULT_AGENT_SUBJECT and VAULT_CLINICIAN_USER_IDS
#     override the file.
#   - docker, curl, and jq on the host.
#
# What it configures (all stock Vault Enterprise features, no custom plugin):
#   1. database/ secrets engine, connection "healthcare", roles
#      healthcare-records and healthcare-records-vip (5-minute TTL).
#   2. OAuth resource server profile "verify" that trusts the IBM Verify JWKS.
#   3. Policies: healthcare-clinician, healthcare-agent-ceiling, healthcare-mcp.
#   4. Entities + aliases for the agent and each clinician.
#   5. An Agent Registry record for the agent with the ceiling policy.
#   6. A 24-hour healthcare-mcp service token for the MCP server.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=infra/vault/lib.sh
. "${SCRIPT_DIR}/lib.sh"
load_infra_env "${INFRA_DIR}"

MIN_VAULT_VERSION="2.1.1"
DB_MOUNT="database"
DB_CONNECTION="healthcare"
ROLE_STANDARD="healthcare-records"
ROLE_VIP="healthcare-records-vip"
AGENT_ENTITY_NAME="${VAULT_AGENT_ENTITY_NAME:-vva-healthcare-agent}"
AGENT_DISPLAY_NAME="${VAULT_AGENT_DISPLAY_NAME:-vva-healthcare-agent}"
CEILING_POLICY="healthcare-agent-ceiling"
ACTOR_CLAIM="${VAULT_OAUTH_ACTOR_CLAIM:-actor-token.sub}"
VERIFY_OUTPUT="${VERIFY_OUTPUT:-${INFRA_DIR}/verify/verify-output.json}"

POSTGRES_HOST="${POSTGRES_HOST:-postgres}"
POSTGRES_PORT="${POSTGRES_PORT:-5432}"
POSTGRES_DB="${POSTGRES_DB:-healthcare}"
POSTGRES_ADMIN_USER="${POSTGRES_ADMIN_USER:-vva_admin}"
POSTGRES_ADMIN_PASSWORD="${POSTGRES_ADMIN_PASSWORD:-vva_admin_local_dev_only}"

# The rest of the cookbook uses VERIFY_TENANT_HOST (hostname only, no scheme).
# VERIFY_TENANT_URL stays as an override for anyone who exports it directly.
if [ -z "${VERIFY_TENANT_URL:-}" ] && [ -n "${VERIFY_TENANT_HOST:-}" ]; then
  VERIFY_TENANT_URL="https://${VERIFY_TENANT_HOST}"
fi
VERIFY_TENANT_URL="${VERIFY_TENANT_URL:?VERIFY_TENANT_HOST (preferred) or VERIFY_TENANT_URL must be set. Add VERIFY_TENANT_HOST=<your-tenant>.verify.ibm.com to infra/.env.}"
VERIFY_TENANT_URL="${VERIFY_TENANT_URL%/}"

echo "[bootstrap] Vault addr: ${VAULT_ADDR}"
echo "[bootstrap] Roles:      ${ROLE_STANDARD}, ${ROLE_VIP}"
echo ""

# ── 1. Fail fast unless this is Vault Enterprise 2.1.1 or later ──────────────
HEALTH=$(curl -s "${VAULT_ADDR}/v1/sys/health" || true)
if [ -z "${HEALTH}" ]; then
  echo "ERROR: Vault is not answering at ${VAULT_ADDR}. Start it with: cd infra && docker compose up -d vault"
  exit 1
fi
VAULT_VERSION_RAW=$(echo "${HEALTH}" | jq -r '.version // empty')
VAULT_ENTERPRISE=$(echo "${HEALTH}" | jq -r '.enterprise // false')
VAULT_VERSION="${VAULT_VERSION_RAW%%+*}"
VAULT_VERSION="${VAULT_VERSION%%-*}"
case "${VAULT_VERSION_RAW}" in *+ent*) VAULT_ENTERPRISE=true ;; esac

if [ "${VAULT_ENTERPRISE}" != "true" ]; then
  echo "ERROR: Vault at ${VAULT_ADDR} reports version '${VAULT_VERSION_RAW}', which is not Vault Enterprise."
  echo "       This lab needs Vault Enterprise 2.1.1 or later (OAuth resource server profiles and"
  echo "       the Agent Registry are Enterprise-only). Set VAULT_LICENSE in infra/.env, leave"
  echo "       VAULT_IMAGE unset or point it at a hashicorp/vault-enterprise tag, then:"
  echo "         cd infra && docker compose up -d --force-recreate vault"
  exit 1
fi
LOWEST=$(printf '%s\n%s\n' "${MIN_VAULT_VERSION}" "${VAULT_VERSION}" | sort -V | head -n1)
if [ "${LOWEST}" != "${MIN_VAULT_VERSION}" ]; then
  echo "ERROR: Vault Enterprise ${VAULT_VERSION_RAW} is too old. This lab needs ${MIN_VAULT_VERSION} or later."
  echo "       Set VAULT_IMAGE in infra/.env to a newer hashicorp/vault-enterprise tag and recreate the container."
  exit 1
fi
echo "[bootstrap] Vault Enterprise ${VAULT_VERSION_RAW}: OK"

# ── 2. Resolve the agent subject and the clinicians ──────────────────────────
AGENT_SUBJECT="${VAULT_AGENT_SUBJECT:-}"
CLINICIANS="${VAULT_CLINICIAN_USER_IDS:-}"
if [ -f "${VERIFY_OUTPUT}" ]; then
  if [ -z "${AGENT_SUBJECT}" ]; then
    AGENT_SUBJECT=$(jq -r '.agentSubject // empty' "${VERIFY_OUTPUT}")
  fi
  if [ -z "${CLINICIANS}" ]; then
    CLINICIANS=$(jq -r '[.clinicians[]? | select(.userId != null and .userId != "") | "\(.userId):\(.username)"] | join(",")' "${VERIFY_OUTPUT}")
  fi
fi
if [ -z "${AGENT_SUBJECT}" ]; then
  echo "ERROR: no agent subject found."
  echo "       Run the Verify bootstrap first (cd infra/verify && npm run bootstrap); it writes"
  echo "       agentSubject to ${VERIFY_OUTPUT}. Or export VAULT_AGENT_SUBJECT=<sub of the agent's token>."
  exit 1
fi
if [ -z "${CLINICIANS}" ]; then
  echo "ERROR: no clinicians found."
  echo "       Set VERIFY_CLINICIAN_USERNAMES in infra/verify/.env and re-run the Verify bootstrap,"
  echo "       or export VAULT_CLINICIAN_USER_IDS=<verify-user-id>:<name>[,...]."
  exit 1
fi
echo "[bootstrap] Agent subject: ${AGENT_SUBJECT}"
echo "[bootstrap] Clinicians:    ${CLINICIANS}"

# ── 3. Resolve the Verify issuer and JWKS URI ────────────────────────────────
# Read them from the tenant's discovery document so the issuer_id matches the
# iss claim byte for byte. Fall back to the /oauth2 defaults if discovery is
# unreachable from this host.
DISCOVERY=$(curl -sf "${VERIFY_TENANT_URL}/oauth2/.well-known/openid-configuration" || true)
if [ -n "${DISCOVERY}" ]; then
  VERIFY_ISSUER="${VERIFY_ISSUER:-$(echo "${DISCOVERY}" | jq -r '.issuer // empty' 2>/dev/null || true)}"
  VERIFY_JWKS_URI="${VERIFY_JWKS_URI:-$(echo "${DISCOVERY}" | jq -r '.jwks_uri // empty' 2>/dev/null || true)}"
else
  echo "[bootstrap] WARNING: could not read ${VERIFY_TENANT_URL}/oauth2/.well-known/openid-configuration; using /oauth2 defaults."
fi
VERIFY_ISSUER="${VERIFY_ISSUER:-${VERIFY_TENANT_URL}/oauth2}"
VERIFY_JWKS_URI="${VERIFY_JWKS_URI:-${VERIFY_TENANT_URL}/oauth2/jwks}"
echo "[bootstrap] Verify issuer: ${VERIFY_ISSUER}"
echo "[bootstrap] Verify JWKS:   ${VERIFY_JWKS_URI}"
echo ""

# ── 4. Ensure the KV v2 secrets engine is mounted at secret/ ─────────────────
# Vault dev mode mounts KV v2 at secret/ by default; the explicit check makes
# this script work against a non-dev Vault as well.
if ! vcli secrets list -format=json | jq -e 'has("secret/")' >/dev/null; then
  vcli secrets enable -path=secret -version=2 kv
  echo "[bootstrap] KV v2 secrets engine enabled at secret/."
else
  echo "[bootstrap] KV v2 secrets engine already enabled at secret/."
fi

# ── 5. Enable the stock database secrets engine at database/ ─────────────────
if ! vcli secrets list -format=json | jq -e --arg m "${DB_MOUNT}/" 'has($m)' >/dev/null; then
  vcli secrets enable -path="${DB_MOUNT}" database
  echo "[bootstrap] Database secrets engine enabled at ${DB_MOUNT}/."
else
  echo "[bootstrap] Database secrets engine already enabled at ${DB_MOUNT}/."
fi

# ── 6. Connection config. Vault connects as the Postgres admin user, which ───
#       has CREATE ROLE. {{username}} and {{password}} are templated so the
#       admin password is never embedded in the stored URL.
vcli write "${DB_MOUNT}/config/${DB_CONNECTION}" \
  plugin_name=postgresql-database-plugin \
  connection_url="postgresql://{{username}}:{{password}}@${POSTGRES_HOST}:${POSTGRES_PORT}/${POSTGRES_DB}?sslmode=disable" \
  allowed_roles="${ROLE_STANDARD},${ROLE_VIP}" \
  username="${POSTGRES_ADMIN_USER}" \
  password="${POSTGRES_ADMIN_PASSWORD}" >/dev/null
echo "[bootstrap] Database connection ${DB_MOUNT}/config/${DB_CONNECTION} written."

# ── 7. Two roles with identical SQL. They differ only in the path, and the ───
#       path is what the RAR names. IBM Verify only puts the -vip path into an
#       OBO after step-up MFA, so the second role is the VIP gate.
write_role() {
  local role="$1"
  jq -n \
    --arg db "${DB_CONNECTION}" \
    '{
      db_name: $db,
      creation_statements: [
        "CREATE ROLE \"{{name}}\" WITH LOGIN PASSWORD '\''{{password}}'\'' VALID UNTIL '\''{{expiration}}'\'';",
        "GRANT healthcare_read_template TO \"{{name}}\";"
      ],
      revocation_statements: [
        "DROP ROLE IF EXISTS \"{{name}}\";"
      ],
      default_ttl: "300s",
      max_ttl: "300s"
    }' | vcli_json write "${DB_MOUNT}/roles/${role}" - >/dev/null
  echo "[bootstrap] Role ${DB_MOUNT}/roles/${role} written (5-minute TTL)."
}
write_role "${ROLE_STANDARD}"
write_role "${ROLE_VIP}"

# ── 8. OAuth resource server profile: trust JWTs signed by IBM Verify ────────
# clock_skew_leeway=60 tolerates Docker VM clock drift. No audiences: IBM Verify STS-issued tokens are not audience-restricted for
# Vault. RAR stays required (optional_authorization_details defaults false).
jq -n \
  --arg iss "${VERIFY_ISSUER}" \
  --arg jwks "${VERIFY_JWKS_URI}" \
  --arg actor "${ACTOR_CLAIM}" \
  '{
    issuer_id: $iss,
    use_jwks: true,
    jwks_uri: $jwks,
    user_claim: "sub",
    actor_claim: $actor,
    clock_skew_leeway: 60,
    supported_algorithms: ["RS256"]
  }' | vcli_json write "sys/config/oauth-resource-server/${OAUTH_PROFILE_NAME}" - >/dev/null
echo "[bootstrap] OAuth resource server profile ${OAUTH_PROFILE_NAME} written (actor_claim ${ACTOR_CLAIM})."

PROFILE_ISSUER=$(profile_issuer)
if [ -z "${PROFILE_ISSUER}" ]; then
  echo "ERROR: could not read back the issuer_id of profile ${OAUTH_PROFILE_NAME}."
  exit 1
fi

# ── 9. Policies ──────────────────────────────────────────────────────────────
for policy in healthcare-clinician healthcare-agent-ceiling healthcare-mcp; do
  vcli_json policy write "${policy}" - < "${SCRIPT_DIR}/policies/${policy}.hcl" >/dev/null
  echo "[bootstrap] Policy ${policy} written."
done

# ── 10. Agent identity: entity, alias, Agent Registry record ─────────────────
AGENT_ENTITY_ID=$(ensure_entity "${AGENT_ENTITY_NAME}" "${AGENT_SUBJECT}")
ensure_alias "${AGENT_ENTITY_ID}" "${AGENT_SUBJECT}" "${PROFILE_ISSUER}"

REGISTRY_BODY=$(jq -n \
  --arg dn "${AGENT_DISPLAY_NAME}" \
  --arg eid "${AGENT_ENTITY_ID}" \
  --arg ceiling "${CEILING_POLICY}" \
  '{
    display_name: $dn,
    entity_id: $eid,
    description: "mcp-verify-vault healthcare agent (IBM Verify client_credentials identity)",
    ceiling_policies: [$ceiling]
  }')
# Upsert: the documented read is by entity id, and agent-registry/register
# updates the record in place when it is given the existing record's id.
EXISTING_REG_ID=$(vcli read -format=json "agent-registry/registration/entity-id/${AGENT_ENTITY_ID}" 2>/dev/null | jq -r '.data.id // empty' || true)
if [ -n "${EXISTING_REG_ID}" ]; then
  echo "${REGISTRY_BODY}" | jq --arg id "${EXISTING_REG_ID}" '. + {id: $id}' | vcli_json write agent-registry/register - >/dev/null
  echo "[bootstrap] Agent Registry record ${AGENT_DISPLAY_NAME} updated (ceiling ${CEILING_POLICY})."
else
  echo "${REGISTRY_BODY}" | vcli_json write agent-registry/register - >/dev/null
  echo "[bootstrap] Agent Registry record ${AGENT_DISPLAY_NAME} created (ceiling ${CEILING_POLICY})."
fi

# ── 11. Human identities: one entity + alias + policy per clinician ──────────
IFS=',' read -r -a CLINICIAN_LIST <<< "${CLINICIANS}"
for entry in "${CLINICIAN_LIST[@]}"; do
  entry="$(echo "${entry}" | xargs)"
  [ -z "${entry}" ] && continue
  user_id="${entry%%:*}"
  name="${entry#*:}"
  [ "${name}" = "${entry}" ] && name="${user_id}"
  add_clinician "${user_id}" "${name}"
done

# ── 12. Service token for the MCP server ─────────────────────────────────────
MCP_TOKEN=$(vcli token create -policy=healthcare-mcp -ttl=24h -format=json | jq -r .auth.client_token)
echo ""
echo "==============================================================="
echo " MCP server Vault token (24h TTL, policy healthcare-mcp):"
echo "   ${MCP_TOKEN}"
echo ""
echo " Put this in mcp-server/.env as VAULT_TOKEN=..."
echo " It reads two KV secrets and revokes leases. It cannot read"
echo " database credentials; those need a clinician OBO JWT."
echo "==============================================================="
