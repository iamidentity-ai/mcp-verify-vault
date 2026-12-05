# MCP server

Exposes two healthcare tools over the Model Context Protocol (MCP) on `POST /mcp`. The agent calls this server. The server orchestrates: read the bearer, mint the agent's actor token, run Token Exchange at IBM Verify with a `vault:path_access` RAR, present the OBO JWT to Vault Enterprise as the Vault token, read a 5-minute Postgres credential from `database/creds/healthcare-records` (or `-vip` after step-up MFA), run the SQL, revoke the lease, return the result.

## Quick start

```bash
cp .env.example .env   # then fill in the values
npm install
npm run dev            # serves on http://127.0.0.1:3012
```

Endpoints:

- `GET  /healthz` -- liveness probe
- `POST /mcp`    -- the MCP-protocol JSON-RPC endpoint the agent connects to
- `POST /tool`   -- a simpler REST endpoint that runs the same dispatch (useful for debugging with curl)

Source layout:

- `src/verify/actor-token.ts`: the agent's client_credentials token, cached, used as `actor_token`
- `src/verify/token-exchange.ts`: RFC 8693 Token Exchange plus the `mfa_challenge` two-leg flow
- `src/vault/vault-client.ts`: builds the RAR, runs the exchange, reads `database/creds/<role>` with the OBO, maps Vault errors (`RAR_NO_MATCH`, `CEILING_POLICY_DENIED`, `no alias found`), revokes leases

`npm test` runs the vitest suite; `npm run typecheck` runs `tsc --noEmit`.

See [`docs/mcp-server-setup.md`](../docs/mcp-server-setup.md) for the full setup and [`docs/smoke-test.md`](../docs/smoke-test.md) for the end-to-end smoke test.
