import type { RarEntry, TokenExchangeRequest, TokenExchangeResult } from '../verify/types.js';
import type { exchangeToken as ExchangeTokenFn } from '../verify/token-exchange.js';
import { getActorToken as defaultGetActorToken } from '../verify/actor-token.js';

// Read env at call time (not import time) so tests and late dotenv loads work.
function vaultAddr(): string {
  return (process.env.VAULT_ADDR ?? 'http://127.0.0.1:8200').replace(/\/$/, '');
}
function dbMount(): string {
  return process.env.VAULT_DB_MOUNT ?? 'database';
}
function roleFor(vip: boolean): string {
  return vip
    ? process.env.VAULT_VIP_ROLE ?? 'healthcare-records-vip'
    : process.env.VAULT_ROLE ?? 'healthcare-records';
}

export const RAR_TYPE = 'vault:path_access';

export interface MintedCred {
  username: string;
  password: string;
  leaseId: string;
  ttlSec: number;
}

export interface MintCredOptions {
  /** true -> database/creds/healthcare-records-vip (Verify step-up MFA). */
  vip: boolean;
  /**
   * For the MCP server's own log line only. The vault:path_access type
   * forbids extra fields, so the MRN cannot ride in the RAR.
   */
  patientMrn?: string;
  claims: { access_token: string };
  exchangeToken: typeof ExchangeTokenFn;
  /** Override for tests; defaults to the cached client_credentials token. */
  getActorToken?: () => Promise<string>;
}

/** Vault answered with an error; `code` names the native failure mode. */
export class VaultCredsError extends Error {
  constructor(
    public readonly code:
      | 'rar_no_match'
      | 'ceiling_policy_denied'
      | 'no_alias_found'
      | 'agent_not_registered'
      | 'permission_denied'
      | 'vault_error',
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'VaultCredsError';
  }
}

/** The vault:path_access authorization detail for a database role. */
export function buildRar(vip: boolean): RarEntry {
  return {
    type: RAR_TYPE,
    path: `${dbMount()}/creds/${roleFor(vip)}`,
    capabilities: ['read'],
  };
}

/**
 * Mint a 5-minute PostgreSQL credential from Vault's stock database secrets
 * engine, authorized by an IBM Verify OBO JWT.
 *
 *   1. Build a vault:path_access RAR naming the exact Vault path this call
 *      needs (the standard role, or the -vip role for VIP patients).
 *   2. Get the agent's actor token (client_credentials, cached).
 *   3. Token Exchange at Verify: subject = clinician, actor = agent, plus the
 *      RAR. For the -vip path the Verify access policy fires step-up MFA and
 *      exchangeToken drives the push + poll + jwt_bearer second leg. It
 *      throws MfaError (mfa_no_factor / mfa_denied / mfa_timeout) on failure.
 *   4. GET /v1/database/creds/<role> with the OBO JWT as X-Vault-Token. Vault
 *      validates the JWT against the Verify JWKS and allows the read only if
 *      the agent's ceiling policy, the clinician's policies, and the RAR all
 *      permit it.
 */
export async function mintCred(opts: MintCredOptions): Promise<MintedCred> {
  const rar = buildRar(opts.vip);
  const req: TokenExchangeRequest = {
    subjectToken: opts.claims.access_token,
    scope: 'healthcare:patient:read',
    authorizationDetails: [rar],
  };

  const actorToken = await (opts.getActorToken ?? defaultGetActorToken)();
  const te: TokenExchangeResult = await opts.exchangeToken(req, actorToken);

  if (process.env.MCP_DEBUG_OBO === '1') logOboClaims(te.obo, rar.path);

  const startedAt = Date.now();
  try {
    const cred = await readCreds(rar.path, te.obo);
    logLine({
      event: 'vault_creds_issued',
      path: rar.path,
      vip: opts.vip,
      mfa: te.vipPath,
      patient_mrn: opts.patientMrn,
      obo_jti: te.jti,
      lease_id: cred.leaseId,
      db_user: cred.username,
      ttl_sec: cred.ttlSec,
      duration_ms: Date.now() - startedAt,
    });
    return cred;
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    logLine({
      event: 'vault_creds_denied',
      path: rar.path,
      vip: opts.vip,
      mfa: te.vipPath,
      patient_mrn: opts.patientMrn,
      obo_jti: te.jti,
      error_code: e.code,
      status: e.status,
    });
    throw err;
  }
}

/**
 * Debug aid (MCP_DEBUG_OBO=1): log the OBO's claims, never the token itself.
 * Decoding only, no signature check; Vault is the verifier. Use it to see
 * whether sub, actor-token.sub, and authorization_details are what Vault's
 * OAuth resource server profile expects.
 */
function logOboClaims(obo: string, path: string): void {
  const parts = obo.split('.');
  let claims: Record<string, unknown> | string = 'not a JWT';
  if (parts.length === 3) {
    try {
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as Record<string, unknown>;
    } catch {
      claims = 'undecodable payload';
    }
  }
  logLine({ event: 'obo_claims_debug', path, claims });
}

function logLine(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'vva-mcp-server', ...fields }));
}

async function readCreds(path: string, obo: string): Promise<MintedCred> {
  // A plain read. The OBO JWT is the Vault token; there is no request body.
  const res = await fetch(`${vaultAddr()}/v1/${path}`, {
    method: 'GET',
    headers: { 'X-Vault-Token': obo },
  });
  if (!res.ok) {
    throw explainVaultError(res.status, await res.text(), path);
  }
  const data = (await res.json()) as {
    data: { username: string; password: string };
    lease_id: string;
    lease_duration?: number;
  };
  return {
    username: data.data.username,
    password: data.data.password,
    leaseId: data.lease_id,
    ttlSec: data.lease_duration ?? 300,
  };
}

/** Turn Vault's native agentic IAM errors into something a human can act on. */
export function explainVaultError(status: number, body: string, path: string): VaultCredsError {
  if (body.includes('RAR_NO_MATCH')) {
    return new VaultCredsError('rar_no_match', status,
      `Vault RAR_NO_MATCH on ${path}: the OBO JWT has no vault:path_access authorization detail granting read on this path. ` +
      'Check that the vault:path_access type exists in IBM Verify and is allowed on the Token Exchange app, ' +
      'and that the OBO carries authorization_details (decode it; see docs/troubleshooting.md). ' +
      `Vault said: ${body}`);
  }
  if (body.includes('CEILING_POLICY_DENIED')) {
    return new VaultCredsError('ceiling_policy_denied', status,
      `Vault CEILING_POLICY_DENIED on ${path}: the agent's ceiling policy (healthcare-agent-ceiling) does not allow this path. ` +
      `Re-run infra/vault/bootstrap-vault.sh or fix the policy. Vault said: ${body}`);
  }
  if (/agent registration/i.test(body)) {
    // Verified on 2.2.2+ent: HTTP 400. Applies to every entity the OBO resolves to (clinician and agent).
    return new VaultCredsError('agent_not_registered', status,
      `Vault needs an Agent Registry record for each entity the OBO resolves to (${path}). ` +
      'Run infra/vault/bootstrap-vault.sh (agent) or infra/vault/add-clinician.sh (clinician) again. ' +
      `Vault said: ${body}`);
  }
  if (/no alias found|alias not found/i.test(body)) {
    return new VaultCredsError('no_alias_found', status,
      `Vault could not map the OBO JWT to an entity on ${path} ("no alias found"). Either the clinician's Verify user id ` +
      '(sub) has no entity alias (run infra/vault/add-clinician.sh), the agent alias does not match actor-token.sub, ' +
      `or an alias was created without the profile's issuer. Vault said: ${body}`);
  }
  if (status === 403) {
    return new VaultCredsError('permission_denied', status,
      `Vault denied ${path} (403). The response body is a bare "permission denied" for JWT failures: the cause is only in the Vault ` +
      'server log (docker logs vva-vault 2>&1 | grep -A6 "failed to validate jwt"). Typical causes: no entity alias for the ' +
      'clinician (sub) or the agent (actor-token.sub), a mismatched actor claim, or the clinician entity lacks healthcare-clinician. ' +
      'See docs/troubleshooting.md. ' +
      `Vault said: ${body}`);
  }
  return new VaultCredsError('vault_error', status, `Vault read of ${path} failed: ${status} ${body}`);
}

/**
 * Early-revoke a lease so the ephemeral Postgres user is dropped the moment
 * the SQL completes. Reduces the misuse window from TTL (5 minutes) to
 * milliseconds. Uses the MCP server's service token (policy healthcare-mcp
 * grants update on sys/leases/revoke). Best-effort: swallow errors since
 * the lease will expire on its own.
 */
export async function revokeLease(leaseId: string): Promise<void> {
  try {
    await fetch(`${vaultAddr()}/v1/sys/leases/revoke`, {
      method: 'PUT',
      headers: { 'X-Vault-Token': process.env.VAULT_TOKEN ?? '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ lease_id: leaseId }),
    });
  } catch {
    /* lease will expire naturally; swallow */
  }
}
