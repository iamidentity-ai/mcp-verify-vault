/**
 * Idempotent upsert of the vault:path_access authorization detail type.
 *
 * The type is tenant-wide: every app that lists it shares one schema, and a
 * PUT is a full replace. So the default is conservative: create when missing,
 * report "unchanged" when the schema matches, and when it differs print the
 * diff and leave the live type alone unless allowUpdate is true.
 */
import { isDeepStrictEqual } from 'node:util';

export const RAR_TYPE = 'vault:path_access';

export const AUTH_DETAIL_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: RAR_TYPE,
  type: 'object',
  additionalProperties: false,
  required: ['type', 'path', 'capabilities'],
  properties: {
    type: { const: RAR_TYPE },
    path: { type: 'string', pattern: '^[A-Za-z0-9._/:-]+$' },
    capabilities: {
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: { type: 'string', enum: ['read', 'create', 'update', 'delete', 'sudo', 'list', 'deny'] },
    },
  },
};

// schema is a JSON string, not an object (Verify rejects or ignores a nested object).
export function buildBody(schema: unknown = AUTH_DETAIL_SCHEMA): Record<string, unknown> {
  return {
    type: RAR_TYPE,
    description: 'Vault path access: a Vault path and the capabilities requested on it',
    schema: JSON.stringify(schema),
    useCustomMapping: false,
    signatureStrategy: 'full_hash',
    inlineMode: false,
    consentLabel: 'Allow the agent to use $PRODUCT_NAME$ to access a Vault path on your behalf',
  };
}

export type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any; text: string }>;
export type UpsertResult =
  | { action: 'created' | 'unchanged' | 'updated' }
  | { action: 'differs'; live: unknown; wanted: unknown }
  | { action: 'skipped'; reason: string };

export async function upsertAuthDetailType(call: Call, allowUpdate = false): Promise<UpsertResult> {
  const list = await call('GET', `/v1.0/auth-detail-types?search=type="${RAR_TYPE}"`);
  if (list.status === 401 || list.status === 403 || list.status === 404) {
    return { action: 'skipped', reason: `GET returned ${list.status}: ${list.text}` };
  }
  if (list.status >= 400) throw new Error(`GET auth-detail-types failed: ${list.status} ${list.text}`);
  const hit = (list.json?.authDetailTypes ?? []).find((t: any) => t.type === RAR_TYPE);
  const body = buildBody();
  if (!hit) {
    const res = await call('POST', '/v1.0/auth-detail-types', body);
    if (res.status >= 400) throw new Error(`POST auth-detail-types failed: ${res.status} ${res.text}`);
    return { action: 'created' };
  }
  let live: unknown;
  try { live = typeof hit.schema === 'string' ? JSON.parse(hit.schema) : hit.schema; } catch { live = hit.schema; }
  if (isDeepStrictEqual(live, AUTH_DETAIL_SCHEMA)) return { action: 'unchanged' };
  if (!allowUpdate) return { action: 'differs', live, wanted: AUTH_DETAIL_SCHEMA };
  const res = await call('PUT', `/v1.0/auth-detail-types/${hit.id}`, body);
  if (res.status >= 400) throw new Error(`PUT auth-detail-types failed: ${res.status} ${res.text}`);
  return { action: 'updated' };
}
