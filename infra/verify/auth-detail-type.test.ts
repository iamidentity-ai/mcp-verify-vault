import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upsertAuthDetailType, AUTH_DETAIL_SCHEMA, buildBody, type Call } from './auth-detail-type.js';

function fake(listStatus: number, types: unknown[]) {
  const calls: Array<[string, string]> = [];
  const call: Call = async (method, path) => {
    calls.push([method, path]);
    if (method === 'GET') return { status: listStatus, json: { authDetailTypes: types }, text: 'denied' };
    return { status: 201, json: {}, text: '' };
  };
  return { call, calls };
}

test('creates when missing', async () => {
  const f = fake(200, []);
  assert.equal((await upsertAuthDetailType(f.call)).action, 'created');
  assert.equal(f.calls[1][0], 'POST');
});
test('unchanged when schema matches', async () => {
  const f = fake(200, [{ id: 'x', type: 'vault:path_access', schema: buildBody().schema }]);
  assert.equal((await upsertAuthDetailType(f.call)).action, 'unchanged');
  assert.equal(f.calls.length, 1);
});
test('differs: no write unless allowUpdate', async () => {
  const other = JSON.stringify({ ...AUTH_DETAIL_SCHEMA, required: ['type'] });
  const f = fake(200, [{ id: 'x', type: 'vault:path_access', schema: other }]);
  assert.equal((await upsertAuthDetailType(f.call)).action, 'differs');
  assert.equal(f.calls.length, 1);
  const g = fake(200, [{ id: 'x', type: 'vault:path_access', schema: other }]);
  assert.equal((await upsertAuthDetailType(g.call, true)).action, 'updated');
  assert.deepEqual(g.calls[1], ['PUT', '/v1.0/auth-detail-types/x']);
});
test('403 on GET is skipped, not fatal', async () => {
  const f = fake(403, []);
  assert.equal((await upsertAuthDetailType(f.call)).action, 'skipped');
});
