#!/usr/bin/env bash
# Add one more clinician to Vault after the main bootstrap has run.
#
# Usage:
#   bash infra/vault/add-clinician.sh <verify-user-id> <name>
#
# <verify-user-id> is the IBM Verify user id (the "sub" of the clinician's
# access token, for example 643007LUAJ), not the username or email. Find it in
# the Verify Admin UI under Directory -> Users & groups -> <user>, or in
# infra/verify/verify-output.json after re-running the Verify bootstrap with
# the username added to VERIFY_CLINICIAN_USERNAMES.
#
# Creates (idempotently) a Vault entity named clinician-<name>, binds it to
# the Verify user id with an entity alias on the "verify" OAuth resource
# server profile, and attaches the healthcare-clinician policy.

set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: bash infra/vault/add-clinician.sh <verify-user-id> <name>" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=infra/vault/lib.sh
. "${SCRIPT_DIR}/lib.sh"
load_infra_env "${INFRA_DIR}"

add_clinician "$1" "$2"
echo "[bootstrap] Clinician $2 ($1) is ready. Their OBO JWTs now resolve to a Vault entity."
