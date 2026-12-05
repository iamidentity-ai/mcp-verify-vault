# Policy for the MCP server's 24-hour service token.
#
# The service token has NO database access. Per-call PostgreSQL credentials
# are requested with the clinician's OBO JWT (presented as X-Vault-Token),
# and Vault evaluates that request against the agent ceiling policy, the
# clinician's entity policy, and the RAR in the JWT. The service token only
# does housekeeping:
#   1. read the Verify Token Exchange client secret from KV
#   2. read the Verify agent identity client secret from KV (used to mint
#      the actor token for each Token Exchange)
#   3. revoke a database lease early, once the SQL has finished

path "secret/data/VERIFY_TE_CLIENT_SECRET" {
  capabilities = ["read"]
}

path "secret/data/VERIFY_AGENT_CLIENT_SECRET" {
  capabilities = ["read"]
}

path "sys/leases/revoke" {
  capabilities = ["update"]
}
