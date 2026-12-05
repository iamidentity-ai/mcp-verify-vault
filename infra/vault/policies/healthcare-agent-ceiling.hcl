# Ceiling policy for the healthcare agent (registered in the Vault Agent
# Registry). The agent can never exceed these permissions, whoever it acts
# for. Anything outside this list fails with CEILING_POLICY_DENIED.

path "database/creds/healthcare-records" {
  capabilities = ["read"]
}

path "database/creds/healthcare-records-vip" {
  capabilities = ["read"]
}
