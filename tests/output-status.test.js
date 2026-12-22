'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers/test-server');

test('output status, player privacy and Stop All work on a running server', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  const alice = await server.addPlayer('Alice');
  const bob = await server.addPlayer('Bob');

  const status = (await server.request('/api/output-status')).data;
  assert.deepEqual(status.players.map(player => player.name), ['Alice', 'Bob']);
  assert.equal(status.providers.shock.configured, true);
  assert.equal(status.providers.shock.reachable, false, 'without a token, Shock is not reachable');

  const link = (await server.request('/api/player-links')).data.links.find(item => item.playerId === alice);
  const key = new URL(link.url).searchParams.get('key');
  const page = (await server.request(`/api/player/${encodeURIComponent(alice)}/state?key=${key}`)).data;
  assert.equal(page.outputStatus.playerId, alice);
  assert.deepEqual(page.players, [{ id: alice, name: 'Alice' }, { id: bob, name: 'Bob' }], 'other players are listed without their devices');
  assert.equal(JSON.stringify(page).includes('fake-Bob'), false);
  assert.equal((await server.request(`/api/player/${encodeURIComponent(bob)}/state?key=${key}`)).status, 403);

  const { outputRunToken } = (await server.request('/api/output-run', {})).data;
  const stopped = await server.request('/api/host/stop-all', {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.ok, false, 'a stop that was not confirmed is not reported as success');
  assert.equal((await server.request('/api/control', { id: alice, selectedValue: 5, outputRunToken })).status, 400, 'Stop All cancels the round');
});
