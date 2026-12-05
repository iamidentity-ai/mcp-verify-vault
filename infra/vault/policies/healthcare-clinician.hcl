# Baseline policy for a human clinician entity.
#
# Attached to each clinician's Vault entity (bound to their IBM Verify user
# id through an entity alias). On an OBO request Vault intersects this
# policy with the agent's ceiling policy and with the RAR in the JWT, so a
# clinician holding this policy still gets nothing unless the OBO carries a
# matching vault:path_access authorization detail.
#
# Both roles are listed. Which one a given call may use is decided by the
# RAR, and the RAR for the VIP role only exists in an OBO after IBM Verify
# has run step-up MFA.

path "database/creds/healthcare-records" {
  capabilities = ["read"]
}

path "database/creds/healthcare-records-vip" {
  capabilities = ["read"]
}
