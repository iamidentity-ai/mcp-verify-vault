import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenExchangeRequest } from '../verify/types.js';

process.env.VAULT_ADDR = 'http://vault.test:8200';
process.env.VAULT_TOKEN = 'service-token';
delete process.env.VAULT_ROLE;
delete process.env.VAULT_VIP_ROLE;
delete process.env.VAULT_DB_MOUNT;

const { mintCred, buildRar, explainVaultError, revokeLease, VaultCredsError } = await import('./vault-client.js');

type FetchCall = { url: string; init?: RequestInit };

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  }));
  return calls;
}

const credsBody = JSON.stringify({
  lease_id: 'database/creds/healthcare-records/abc',
  lease_duration: 300,
  data: { username: 'v-token-healthcare-xyz', password: 'pw' },
});

function fakeExchange(obo = 'obo.jwt.sig', vipPath = false) {
  return vi.fn(async (_req: TokenExchangeRequest, _actor: string) => ({
    obo,
    expiresIn: 300,
    scope: 'healthcare:patient:read',
    jti: 'jti-1',
    authorizationDetails: _req.authorizationDetails,
    vipPath,
  }));
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('buildRar', () => {
  it('names the standard role path with read only', () => {
    expect(buildRar(false)).toEqual({
      type: 'vault:path_access',
      path: 'database/creds/healthcare-records',
      capabilities: ['read'],
    });
  });

  it('names the -vip role path for VIP reads', () => {
    expect(buildRar(true).path).toBe('database/creds/healthcare-records-vip');
  });

  it('has no fields beyond type, path, capabilities (Verify schema is additionalProperties:false)', () => {
    expect(Object.keys(buildRar(true)).sort()).toEqual(['capabilities', 'path', 'type']);
  });
});

describe('mintCred', () => {
  it('exchanges with the actor token, then GETs the creds path with the OBO as X-Vault-Token', async () => {
    const calls = mockFetch(() => new Response(credsBody, { status: 200 }));
    const exchangeToken = fakeExchange();

    const cred = await mintCred({
      vip: false,
      patientMrn: 'A0001',
      claims: { access_token: 'clinician-token' },
      exchangeToken: exchangeToken as never,
      getActorToken: async () => 'actor-token',
    });

    expect(exchangeToken).toHaveBeenCalledTimes(1);
    const [req, actor] = exchangeToken.mock.calls[0];
    expect(actor).toBe('actor-token');
    expect(req.subjectToken).toBe('clinician-token');
    expect(req.authorizationDetails).toEqual([
      { type: 'vault:path_access', path: 'database/creds/healthcare-records', capabilities: ['read'] },
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://vault.test:8200/v1/database/creds/healthcare-records');
    expect(calls[0].init?.method).toBe('GET');
    expect(calls[0].init?.headers).toMatchObject({ 'X-Vault-Token': 'obo.jwt.sig' });
    expect(calls[0].init?.body).toBeUndefined();

    expect(cred).toEqual({
      username: 'v-token-healthcare-xyz',
      password: 'pw',
      leaseId: 'database/creds/healthcare-records/abc',
      ttlSec: 300,
    });
  });

  it('uses the -vip role for VIP reads', async () => {
    const calls = mockFetch(() => new Response(credsBody, { status: 200 }));
    await mintCred({
      vip: true,
      claims: { access_token: 't' },
      exchangeToken: fakeExchange('obo', true) as never,
      getActorToken: async () => 'a',
    });
    expect(calls[0].url).toBe('http://vault.test:8200/v1/database/creds/healthcare-records-vip');
  });

  it('logs the patient MRN in its own structured line (not in the RAR)', async () => {
    mockFetch(() => new Response(credsBody, { status: 200 }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await mintCred({
      vip: false,
      patientMrn: 'A0042',
      claims: { access_token: 't' },
      exchangeToken: fakeExchange() as never,
      getActorToken: async () => 'a',
    });
    const line = JSON.parse(log.mock.calls.at(-1)![0] as string);
    expect(line).toMatchObject({ event: 'vault_creds_issued', patient_mrn: 'A0042', obo_jti: 'jti-1' });
  });

  it('maps a RAR_NO_MATCH 403 to a VaultCredsError', async () => {
    mockFetch(() => new Response(
      '{"errors":["RAR_NO_MATCH: No valid authorization_details claim found matching this request."]}',
      { status: 403 },
    ));
    const p = mintCred({
      vip: false,
      claims: { access_token: 't' },
      exchangeToken: fakeExchange() as never,
      getActorToken: async () => 'a',
    });
    await expect(p).rejects.toBeInstanceOf(VaultCredsError);
    await expect(p).rejects.toMatchObject({ code: 'rar_no_match', status: 403 });
  });
});

describe('explainVaultError', () => {
  it('recognises CEILING_POLICY_DENIED', () => {
    const e = explainVaultError(403, '{"errors":["CEILING_POLICY_DENIED: actor ceiling policy denied permission"]}', 'p');
    expect(e.code).toBe('ceiling_policy_denied');
  });

  it('recognises the real 2.2.2 ceiling and RAR_NO_MATCH bodies', () => {
    const ceil = '{"errors":["2 errors occurred:\\n\\t* CEILING_POLICY_DENIED: actor ceiling policy denied permission\\n\\t* permission denied\\n\\n"]}';
    expect(explainVaultError(403, ceil, 'p').code).toBe('ceiling_policy_denied');
    const rar = '{"errors":["2 errors occurred:\\n\\t* RAR_NO_MATCH: No valid authorization_details claim found matching this request.\\n\\t* permission denied\\n\\n"]}';
    expect(explainVaultError(403, rar, 'p').code).toBe('rar_no_match');
  });
  it('recognises the unregistered-entity 400', () => {
    const body = '{"errors":["OAuth credentials require the entity to have an agent registration; please register the entity via the agent-registry path permission denied"]}';
    expect(explainVaultError(400, body, 'p').code).toBe('agent_not_registered');
  });
  it('recognises "no alias found"', () => {
    const e = explainVaultError(403, '{"errors":["no alias found"]}', 'p');
    expect(e.code).toBe('no_alias_found');
    expect(e.message).toMatch(/add-clinician\.sh/);
  });

  it('falls back to permission_denied for other 403s', () => {
    expect(explainVaultError(403, '{"errors":["permission denied"]}', 'p').code).toBe('permission_denied');
  });

  it('falls back to vault_error for non-403s', () => {
    expect(explainVaultError(500, 'boom', 'p').code).toBe('vault_error');
  });
});

describe('revokeLease', () => {
  it('uses the service token, not an OBO', async () => {
    const calls = mockFetch(() => new Response(null, { status: 204 }));
    await revokeLease('lease-1');
    expect(calls[0].url).toBe('http://vault.test:8200/v1/sys/leases/revoke');
    expect(calls[0].init?.headers).toMatchObject({ 'X-Vault-Token': 'service-token' });
    expect(JSON.parse(calls[0].init?.body as string)).toEqual({ lease_id: 'lease-1' });
  });
});
