import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.VERIFY_TENANT_HOST = 'tenant.example.com';
process.env.VERIFY_AGENT_CLIENT_ID = 'agent-client-id';
process.env.VERIFY_AGENT_CLIENT_SECRET = 'agent-secret';
// Force the secret cache onto its env fallback.
delete process.env.VAULT_ADDR;
delete process.env.VAULT_TOKEN;

const { getActorToken, resetActorTokenCache } = await import('./actor-token.js');

beforeEach(() => resetActorTokenCache());
afterEach(() => vi.unstubAllGlobals());

describe('getActorToken', () => {
  it('mints with client_credentials and caches until near expiry', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: 'actor-1', expires_in: 3600 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await getActorToken()).toBe('actor-1');
    expect(await getActorToken()).toBe('actor-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://tenant.example.com/oauth2/token');
    const body = new URLSearchParams(init.body as string);
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('client_id')).toBe('agent-client-id');
    expect(body.get('client_secret')).toBe('agent-secret');
  });

  it('re-mints when the cached token is inside the refresh window', async () => {
    let n = 0;
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: `actor-${++n}`, expires_in: 30 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await getActorToken()).toBe('actor-1');
    // expires_in 30s is already inside the 60s refresh skew.
    expect(await getActorToken()).toBe('actor-2');
  });

  it('throws with the Verify error body on failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"invalid_client"}', { status: 401 })));
    await expect(getActorToken()).rejects.toThrow(/invalid_client/);
  });
});
