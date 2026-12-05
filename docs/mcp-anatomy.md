## Anatomy of an MCP Call

The smoke test in chapter 10 proved that the chain works. This chapter explains the *code* that makes each step work. Three files inside `mcp-server/src/` carry the security model. The snippets below are quoted verbatim from the repo; the prose around each one names which property of the [identity chain](./identity-chain.md) it enforces.

Read this chapter with `mcp-server/src/` open in a second window. The point is not to discover anything you have not already seen — the smoke test exercised every line of this code. The point is to *name* the load-bearing line in each file so a security reviewer can audit them in 15 minutes instead of an hour.

## 1. Reject unauthenticated requests before doing any work

The very first check in `mcp-server/src/index.ts`:

```ts
app.post('/tool', async (req, res) => {
  const bearer = (req.header('authorization') || '').replace(/^Bearer /, '');
  if (!bearer) return res.status(401).json({ error: 'missing_bearer' });
  // dispatch only happens with a bearer present
  const result = await dispatchTool(toolName, args, bearer);
  res.json(result);
});
```

A request without a `Authorization: Bearer` header never reaches a tool handler. Notice what the MCP server does *not* do here: it does not parse the bearer, it does not check the bearer against a local key, it does not validate the bearer's expiration. Validating the bearer happens at IBM Verify in step 3, where Verify is the authoritative source for whether the token is still active. The MCP server's job at this layer is just "presence check."

This is the first guarantee in the chain: no anonymous calls. A request that arrives with no Bearer header gets `401 missing_bearer` in under a millisecond.

## 2. Every tool call builds a fresh, action-specific RAR

The relevant lines from `mcp-server/src/tools/get-patient-record.ts`:

```ts
const vipCred = await mintCred({
  vip: true,
  patientMrn: mrn,
  claims,
  exchangeToken: opts.exchangeToken ?? (await import('../verify/token-exchange.js')).exchangeToken,
});
```

And the RAR `mintCred` builds from that flag, in `mcp-server/src/vault/vault-client.ts`:

```ts
export function buildRar(vip: boolean): RarEntry {
  return {
    type: RAR_TYPE,
    path: `${dbMount()}/creds/${roleFor(vip)}`,
    capabilities: ['read'],
  };
}
```

The MCP server does not decide whether step-up MFA fires. It *declares* the Vault path it is about to read (`database/creds/healthcare-records-vip` for a VIP chart) and lets Verify's access policy decide. The CELX rule in `infra/verify/bootstrap-verify.ts` matches `type == "vault:path_access"` with that path and fires `ACTION_MFA_ALWAYS`; non-VIP reads name `database/creds/healthcare-records` and get `ACTION_ALLOW` with no push. The MRN is passed only for the MCP server's own log line; the `vault:path_access` type has no room for it.

This is the second guarantee: declared intent, not asserted authority. The RAR is the MCP server's *request* for permission, not its claim that it already has permission. Verify is the only entity that can grant the request.

## 3. The Token Exchange handler implements the two-leg MFA flow verbatim

The non-obvious part. The relevant block from `mcp-server/src/verify/token-exchange.ts`:

```ts
// Leg 1: POST /oauth2/token with grant_type=token-exchange + RAR
//   -> 200 OK with scope: "mfa_challenge" if policy demands MFA
//   -> 200 OK with real OBO if policy allows
// Leg 2 (only if mfa_challenge): drive the MFA push internally, then
//   POST /oauth2/token with grant_type=jwt-bearer + the MFA assertion
//   + the SAME RAR re-attached so the post-MFA OBO carries
//   policy-attested authorization_details.
```

The same RAR object is sent on both legs. IBM Verify is the only place that ever signs `authorization_details` into a JWT; the MCP server's role is to construct the RAR and re-submit it on the second leg. Re-attaching the RAR on the `jwt_bearer` leg is non-obvious — Verify does not propagate `authorization_details` through automatically, and an early version of this code missed that — so the included `token-exchange.test.ts` has vitest coverage for the path. The full helper code is in the same file: `triggerOAuthMfaPush`, `pollOAuthMfaStatus`, and `exchangeMfaAssertionWithRAR`.

Both legs also carry the agent's own access token as `actor_token`, so the OBO names the agent (at `actor-token.sub`) as well as the clinician.

This is the third guarantee: policy-attested attribution. Whatever RAR appears in the resulting OBO JWT was approved by IBM Verify's policy engine, not asserted by the MCP server. Vault validates the JWT signature before it evaluates the RAR; a forged RAR would not survive the signature check.

## 4. The MCP server presents the OBO directly to Vault

After the OBO arrives, the MCP server passes it to Vault as the `X-Vault-Token`, from `mcp-server/src/vault/vault-client.ts`:

```ts
// A plain read. The OBO JWT is the Vault token; there is no request body.
const res = await fetch(`${vaultAddr()}/v1/${path}`, {
  method: 'GET',
  headers: { 'X-Vault-Token': obo },
});
```

The OBO is *its own* Vault credential. Vault's OAuth resource server profile validates the OBO JWT against the IBM Verify JWKS, resolves `sub` to the clinician's entity and `actor-token.sub` to the agent's entity (which must be in the Agent Registry), and allows the read only if the agent's ceiling policy, the clinician's policy, and the embedded `authorization_details` all permit it. If they do, the stock database secrets engine mints a fresh PostgreSQL role with a 5-minute lease and returns the username and password. If not, Vault returns `403` with `RAR_NO_MATCH`, `CEILING_POLICY_DENIED`, or `no alias found`, which `explainVaultError` turns into a message that says which link failed.

This is what makes the entire chain "policy enforced at every hop" rather than "policy enforced once at the front door." Even if a sophisticated attacker convinced the MCP server to skip the Verify step, they would still need a valid Verify-signed OBO to get a database credential out of Vault.

## 5. The ephemeral credential runs one SELECT, then the lease is revoked

The lifetime of the credential is one statement:

```ts
const pool = new Pool({ user: cred.username, password: cred.password, ... });
try {
  const result = await pool.query(sql, args);
  return result.rows;
} finally {
  await pool.end();
  await revokeLease(cred.leaseId);
}
```

`revokeLease()` calls `PUT /v1/sys/leases/revoke` with the MCP server's service token, which immediately drops the ephemeral PostgreSQL role. Vault audit records both the mint and the revoke, joined by the lease id. PostgreSQL records the SQL statement under the ephemeral role's name. A SIEM joining on the OBO `jti` reassembles the chain end-to-end.

This is the final guarantee: no credential outlives the operation it was minted for. The 5-minute TTL is a backstop; the explicit revoke is the primary mechanism.

## The "almost nothing" list, restated as code

These four properties are the entire local security boundary of the MCP server:

1. The bearer-presence gate is one line: `if (!bearer) return res.status(401).json(...)`.
2. The per-call RAR construction lives inside each tool handler; no shared RAR cache, no RAR memoization.
3. The Token Exchange handler is one file (`verify/token-exchange.ts`); it is the only place in the codebase that POSTs to `/oauth2/token`.
4. The Postgres call uses Vault's ephemeral credential and revokes it in a `finally`; no long-lived pool, no admin connection string in `.env`.

If a reviewer asks "show me where the authorization logic lives in this codebase," the honest answer is: it does not. The authorization decision is in IBM Verify. The credential-minting decision is in HashiCorp Vault. The MCP server is the orchestrator that calls both at the right time.

## What you just did

You read the five load-bearing pieces of code in `mcp-server/src/`. Together, they implement the [identity chain](./identity-chain.md) from chapter 2. You can now point at a specific file and line for each of the three guarantees Verify provides and the four properties the MCP server is forbidden from violating.

## What you'll do next

If you have not run [End-to-end smoke test](./smoke-test.md) yet, run it now and watch the code in this chapter execute in real time. If something in the chain misbehaves during your own testing, [Troubleshooting](./troubleshooting.md) covers the most common gotchas. Otherwise, move on to [Logging for an enterprise SIEM](./siem-logging.md) to see how the audit surfaces in this stack join on a single `jti`.
