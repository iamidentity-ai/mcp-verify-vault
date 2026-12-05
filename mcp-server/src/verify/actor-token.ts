import { getSecret, invalidateSecret } from '../vault/secret-cache.js';

/**
 * The agent's own access token, used as actor_token on every Token Exchange.
 *
 * Minted with client_credentials against the Verify "agent identity" OIDC app
 * (infra/verify/bootstrap-verify.ts creates it). Its sub is what Vault's
 * agent entity alias is bound to, by way of the actor-token.sub claim the TE
 * app copies into the OBO.
 *
 * Cached in process until shortly before it expires, so a burst of tool calls
 * costs one client_credentials round trip, not one per call. The client
 * secret comes from Vault KV through the same secret cache the TE secret uses.
 */

const AGENT_SECRET_PATH = 'secret/data/VERIFY_AGENT_CLIENT_SECRET';
const AGENT_SECRET_FIELD = 'value';
const AGENT_SECRET_ENV_FALLBACK = 'VERIFY_AGENT_CLIENT_SECRET';

// Refresh this many ms before exp so an in-flight exchange never carries an
// actor token that expires mid-request.
const REFRESH_SKEW_MS = 60_000;

let cached: { token: string; expiresAt: number } | undefined;

/** Test hook: forget the cached actor token. */
export function resetActorTokenCache(): void {
  cached = undefined;
}

export async function getActorToken(): Promise<string> {
  if (cached && cached.expiresAt - REFRESH_SKEW_MS > Date.now()) return cached.token;

  const base = `https://${process.env.VERIFY_TENANT_HOST}`;
  const clientId = process.env.VERIFY_AGENT_CLIENT_ID;
  if (!clientId) {
    throw new Error(
      'VERIFY_AGENT_CLIENT_ID is not set. Copy agentClientId from infra/verify/verify-output.json into mcp-server/.env.',
    );
  }

  const mint = async (secret: string) =>
    fetch(`${base}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: secret,
      }),
    });

  let res = await mint(await getSecret(AGENT_SECRET_PATH, AGENT_SECRET_FIELD, AGENT_SECRET_ENV_FALLBACK));
  if (res.status === 400 || res.status === 401) {
    // Secret may have been rotated in Vault since we cached it; retry once.
    invalidateSecret(AGENT_SECRET_PATH, AGENT_SECRET_FIELD);
    res = await mint(await getSecret(AGENT_SECRET_PATH, AGENT_SECRET_FIELD, AGENT_SECRET_ENV_FALLBACK));
  }
  if (!res.ok) {
    throw new Error(`Agent actor token (client_credentials) failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error('Agent actor token response has no access_token');
  const ttlMs = (typeof body.expires_in === 'number' ? body.expires_in : 300) * 1000;
  cached = { token: body.access_token, expiresAt: Date.now() + ttlMs };
  return body.access_token;
}
