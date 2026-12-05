#!/usr/bin/env bash
# Shared helpers for infra/vault/bootstrap-vault.sh and
# infra/vault/add-clinician.sh. Source this file; do not run it.
#
# Every Vault call runs the vault CLI inside the vva-vault container, so the
# host only needs docker, curl, and jq.

VAULT_CONTAINER="${VAULT_CONTAINER:-vva-vault}"
OAUTH_PROFILE_NAME="${VAULT_OAUTH_PROFILE_NAME:-verify}"
CLINICIAN_POLICY="healthcare-clinician"

log() { echo "[bootstrap] $*" >&2; }

load_infra_env() {
  local infra_dir="$1"
  # Source infra/.env so the values live in one file instead of on the
  # command line. Safe to run if the file does not exist.
  if [ -f "${infra_dir}/.env" ]; then
    set -a
    # shellcheck disable=SC1091
    . "${infra_dir}/.env"
    set +a
  fi
  export VAULT_ADDR="${VAULT_ADDR:-http://127.0.0.1:8200}"
  # VAULT_DEV_ROOT_TOKEN is the canonical name in infra/.env (matches the
  # value docker-compose passes to the vault container). VAULT_TOKEN is
  # accepted as an alias.
  export VAULT_TOKEN="${VAULT_TOKEN:-${VAULT_DEV_ROOT_TOKEN:-vva-dev-root-token}}"
}

# vault CLI inside the container. No stdin attached, so it is safe inside
# `while read` loops.
vcli() {
  docker exec -e VAULT_TOKEN="${VAULT_TOKEN}" -e VAULT_ADDR="http://127.0.0.1:8200" \
    "${VAULT_CONTAINER}" vault "$@"
}

# vault CLI inside the container with stdin attached, for `vault write <path> -`
# calls that take a JSON body on stdin.
vcli_json() {
  docker exec -i -e VAULT_TOKEN="${VAULT_TOKEN}" -e VAULT_ADDR="http://127.0.0.1:8200" \
    "${VAULT_CONTAINER}" vault "$@"
}

# Read the issuer_id stored on the OAuth resource server profile. Entity
# aliases must carry the same issuer, or OBO authentication fails with
# "no alias found".
profile_issuer() {
  vcli read -format=json "sys/config/oauth-resource-server/${OAUTH_PROFILE_NAME}" 2>/dev/null \
    | jq -r '.data.issuer_id // empty'
}

# ensure_entity <name> <external_id>  -> prints the entity id on stdout.
ensure_entity() {
  local name="$1" ext="$2" id
  id=$(vcli read -format=json "identity/entity/name/${name}" 2>/dev/null | jq -r '.data.id // empty' || true)
  if [ -z "${id}" ]; then
    id=$(vcli write -format=json identity/entity name="${name}" external_id="${ext}" | jq -r '.data.id // empty')
    if [ -z "${id}" ]; then
      echo "ERROR: could not create Vault entity ${name}." >&2
      return 1
    fi
    log "Entity ${name} created (id ${id})."
  else
    log "Entity ${name} already exists (id ${id})."
  fi
  echo "${id}"
}

# ensure_alias <entity_id> <external_id> <issuer>
# The alias name is the external id itself, so a changed Verify id produces a
# new alias instead of silently keeping a stale one.
ensure_alias() {
  local entity_id="$1" ext="$2" issuer="$3" existing
  existing=$(vcli read -format=json "identity/entity/id/${entity_id}" \
    | jq -r --arg n "${ext}" '[.data.aliases[]? | select(.name == $n)] | length')
  if [ "${existing}" != "0" ]; then
    log "Entity alias ${ext} already bound to entity ${entity_id}."
    return 0
  fi
  vcli write identity/entity-alias \
    name="${ext}" \
    canonical_id="${entity_id}" \
    issuer="${issuer}" \
    external_id="${ext}" >/dev/null
  log "Entity alias ${ext} bound to entity ${entity_id} (issuer ${issuer})."
}

# ensure_registration <entity_id> <display_name> <description>
# Vault answers HTTP 400 "OAuth credentials require the entity to have an agent
# registration" for ANY entity an OBO resolves to (the clinician as well as the
# agent) until it has an Agent Registry record. Create-or-update by entity id.
ensure_registration() {
  local entity_id="$1" display="$2" desc="$3" reg_id body
  body=$(jq -n --arg dn "${display}" --arg eid "${entity_id}" --arg d "${desc}" \
    '{display_name: $dn, entity_id: $eid, description: $d}')
  reg_id=$(vcli read -format=json "agent-registry/registration/entity-id/${entity_id}" 2>/dev/null | jq -r '.data.id // empty' || true)
  if [ -n "${reg_id}" ]; then
    log "Agent Registry record for ${display} already exists."
    return 0
  fi
  echo "${body}" | vcli_json write agent-registry/register - >/dev/null
  log "Agent Registry record ${display} created."
}

# add_clinician <verify_user_id> <name>
add_clinician() {
  local user_id="$1" name="$2" issuer entity_name entity_id
  issuer=$(profile_issuer)
  if [ -z "${issuer}" ]; then
    echo "ERROR: OAuth resource server profile '${OAUTH_PROFILE_NAME}' not found in Vault." >&2
    echo "       Run infra/vault/bootstrap-vault.sh first." >&2
    return 1
  fi
  # Entity names allow a limited character set; keep it predictable.
  entity_name="clinician-$(printf '%s' "${name}" | tr -c 'A-Za-z0-9._-' '-')"
  entity_id=$(ensure_entity "${entity_name}" "${user_id}")
  ensure_alias "${entity_id}" "${user_id}" "${issuer}"
  ensure_registration "${entity_id}" "${entity_name}" "Clinician (Verify user ${user_id})"
  vcli write "identity/entity/name/${entity_name}" policies="${CLINICIAN_POLICY}" >/dev/null
  log "Entity ${entity_name} has policy ${CLINICIAN_POLICY}."
}
