## Auditing and Logging

Every tool call leaves audit records in five different places. Each is a standard log surface your SIEM already knows how to ingest. The MCP server writes one structured line per credential that carries the join keys for the others: the OBO's `jti`, the Vault lease id, the ephemeral database user, and the patient MRN. A SOC analyst can start from any surface and walk the chain. This chapter is the table that says which is which, and the section that explains the join.

## The five log surfaces

| Surface | What it captures | Forward to your SIEM via |
|---|---|---|
| **Agent process log** | Per-invocation request id, prompt, the tool calls Strands decided to make, duration, any errors. Streamed to stdout/stderr by uvicorn. | Tail to syslog and forward via your standard agent (Splunk Universal Forwarder, Sentinel Log Analytics agent, QRadar WinCollect, Chronicle Forwarder). Or wrap the process in `systemd-cat` / `logger` to land it in `journald`. |
| **MCP server log** | One JSON line per credential: `event` (`vault_creds_issued` or `vault_creds_denied`), the Vault `path` (which role), `vip`, `mfa`, `patient_mrn`, `obo_jti`, `lease_id`, `db_user`, and timings. | Same syslog forwarder pattern as the agent log. |
| **HashiCorp Vault audit log** | Stock Vault audit: one request entry and one response entry for every authenticated call. Here that is the credential read on `database/creds/<role>` made with the OBO JWT, and the lease revoke on `sys/leases/revoke` made with the MCP server's service token. Entries record the path, the operation, the identity Vault resolved for the caller, and the response (including the issued lease). Sensitive values are HMAC-hashed by default. | Vault's audit device writes JSON to a file, syslog, or socket; all are standard SIEM sources. Enable with `vault audit enable file file_path=/vault/audit.log`. |
| **PostgreSQL session log** | Every SQL statement, with the ephemeral role name Vault generated and the connection start and end. | Postgres `log_destination = stderr` to file, then the same syslog forwarder. Join to the MCP server line on `db_user`. |
| **IBM Verify event stream and CAEP** | Every Verify policy evaluation, MFA challenge issued, MFA approved or denied, OBO issued. Each event carries `requestid` (= `grant_id`) and the user principal. | IBM Verify's CAEP transmitter pushes Security Event Tokens (SETs) to any subscriber that speaks OpenID SSF. Subscribe your SIEM as a receiver. |

If you already aggregate Linux and database logs into a SIEM, you already ingest four of these five. The fifth (IBM Verify) speaks the standards your SOC is moving toward anyway (OpenID Shared Signals Framework and Continuous Access Evaluation Profile).

## The join keys

The OBO JWT minted by IBM Verify carries a unique `jti` (JWT id) claim, and every credential Vault issues has a lease id. The MCP server's `vault_creds_issued` line puts both side by side, together with the database user and the patient MRN. From there:

1.  **IBM Verify's event stream.** Verify records the policy evaluation, any MFA challenge, and the token issuance for the exchange. Join on the clinician, the client id, and the time window, or on the token id where your Verify event schema exposes it.
2.  **The MCP server log.** The `vault_creds_issued` line has `obo_jti`, `lease_id`, `db_user`, `path`, and `patient_mrn`. A `vault_creds_denied` line has `obo_jti`, `path`, and the error code (`rar_no_match`, `ceiling_policy_denied`, `agent_not_registered`, `permission_denied`; a missing alias also shows as `permission_denied`, with the reason in the Vault server log). The patient MRN appears only here: the `vault:path_access` RAR type allows no fields beyond `type`, `path`, and `capabilities`, so neither Verify nor Vault ever sees which patient a call was about.
3.  **The Vault audit entry for the credential read.** Join on the lease id the response carries, on the path, and on the time window. Vault's OAuth resource server profile names `jti` as its `unique_id_claim` by default, and Vault 2.2.2 writes it into the audit entry unhashed, in `auth.metadata.jwt_unique_id` (and inside `auth.display_name`). The same entry carries `auth.entity_id` (the clinician), `auth.metadata.actor_entity_id` and `actor_entity_name` (the agent), `jwt_authorization_details`, `jwt_issuer`, and `jwt_transaction_claim` (the `txn`). So you can join the MCP server's `obo_jti` straight to the Vault audit entry. Enable a file audit device with `vault audit enable file file_path=/vault/audit.log` to see it.
4.  **The Vault audit entry for the lease revoke.** A `sys/leases/revoke` request carrying the same lease id, made with the MCP server's service token.
5.  **The PostgreSQL session log.** Every statement for the call runs as `db_user`, from the `CREATE ROLE` to the `DROP ROLE` on revoke.

Vault HMACs sensitive strings in audit entries by default. If a value you want to join on is hashed, compute the same hash for the plain value and search for that:

```bash
docker exec -e VAULT_TOKEN=vva-dev-root-token vva-vault \
  vault write sys/audit-hash/file input=<value>
```

Expected: a `hash` field you can search for in the audit log (replace `file` with the path of your audit device).

One SIEM query on `obo_jti` or `lease_id` pulls the MCP server line; a second on `lease_id` and `db_user` pulls the Vault and PostgreSQL entries. Splunk: `index=* "<lease_id>" OR "<db_user>" | sort _time`. Sentinel KQL: `search "<lease_id>" | order by TimeGenerated`. No correlation engine is required because the correlation ids are already in the records.

## What the customer does NOT have to build

The conventional answer to "I want to audit an AI agent" is to build a separate telemetry pipeline: an agent-event aggregator, a custom correlation engine, a bespoke parser for whatever the agent framework emits. None of that is necessary here. The reasons:

*   **No aggregator.** The five surfaces above already exist on systems your operations team manages. No new daemon to run.
*   **No correlation engine.** The `jti`, the lease id, and the database user are the correlation ids. Your SIEM's existing query engine is the correlation engine.
*   **No bespoke parser.** Vault audit is JSON. PostgreSQL log is the standard `log_line_prefix` plus statement. CAEP SETs are standard JWS. Every SIEM ships parsers for all three.
*   **No agent telemetry pipeline.** The agent itself does not need to emit custom telemetry. The audit trail is produced by the systems the agent talked to, not by the agent.

## Standards-based, not proprietary

Every audit surface in this stack speaks an open standard. There is no proprietary protocol you have to learn or implement support for. The list:

*   **RFC 8693** OAuth 2.0 Token Exchange (the protocol Verify and the MCP server speak for OBO).
*   **RFC 9396** OAuth 2.0 Rich Authorization Requests (the structure of the `authorization_details` block that survives end-to-end).
*   **OpenID Shared Signals Framework (SSF).** The IBM Verify event stream conforms to SSF.
*   **OpenID Continuous Access Evaluation Profile (CAEP).** Security Event Token (SET) format the transmitter emits.
*   **Vault audit JSON.** A documented HashiCorp schema.
*   **PostgreSQL log_line_prefix.** Standard, configurable, and the same for every SIEM that has ever ingested PostgreSQL logs.
*   **syslog / journald.** The two standard Linux log delivery mechanisms; every SIEM has native ingestion.

If your enterprise architecture review asks for "no proprietary audit pipelines," this stack passes by construction.

## What you just did

You read the five log surfaces, you saw the join keys that tie them together (the OBO `jti`, the Vault lease id, the database user, all on one MCP server line), and you confirmed that every surface in the chain speaks an open standard your SIEM already ingests.

## What's next

You have reached the end of the cookbook. The working chain you have on your laptop is the same chain you would run anywhere else, with the agent and MCP server running on whatever hosting your customer chooses (a container platform, a small VM, a developer laptop) and your existing SIEM in place of the local log tails. Nothing about the security model changes when you move from a laptop to production.

If anything in the chain is misbehaving, [Troubleshooting](./troubleshooting.md) covers the most common gotchas with diagnosis-first prose. If you want a code-level walkthrough of how the MCP server enforces the security chain, the [Anatomy of an MCP Call](./mcp-anatomy.md) chapter quotes the load-bearing files verbatim.
