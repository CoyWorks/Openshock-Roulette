'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { startTestServer } = require('./helpers/test-server');
const { createBrowserGame } = require('./helpers/browser-game');

const clone = value => JSON.parse(JSON.stringify(value));

// Holds the device lookup open, so another request can change the session while the handler waits.
function slowHostServer() {
  let stored = { eliminatedIds: [], playerTokens: {}, objectives: 0 };
  let release;
  const responses = [];
  const context = {
    console, require, clampInt: Number,
    readSessionState: () => clone(stored), writeSessionState: state => { stored = clone(state); },
    getShockers: () => new Promise(resolve => { release = () => resolve({ shockers: [] }); }),
    getConfiguredPlayers: async () => [], getOutputStatusSnapshot: async () => ({}), syncKnownDevicesToDatabase() {},
    publicObjectiveViews: () => [], completePublicObjective: state => { state.objectives += 1; return { ok: true }; },
    economyConfig: () => ({}), hostPageConfig: () => ({}), audiencePageConfig: () => ({}), readEventCards: () => ({ cards: [] }), safety: () => ({}),
    sendJson: (_res, status) => responses.push(status), resolveHostAction() {}, handleControl() {}
  };
  vm.createContext(context);
  for (const file of ['economy-host-state.js', 'host-dashboard-actions.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../server/modules', file), 'utf8'), context);
  return {
    context, responses, stored: () => stored,
    release: () => release(),
    change() { stored = { ...stored, eliminatedIds: ['a'], playerTokens: { b: { shield: 1 } } }; }
  };
}

test('host polling keeps an elimination and purchase made while it was waiting', async () => {
  const host = slowHostServer();
  const poll = host.context.getHostState();
  host.change();
  host.release();
  await poll;
  assert.deepEqual(host.stored().eliminatedIds, ['a']);
  assert.deepEqual(host.stored().playerTokens, { b: { shield: 1 } });
});

test('completing a public objective keeps changes made while it was waiting', async () => {
  const host = slowHostServer();
  host.context.getHostState = async () => ({});
  const action = host.context.resolvePublicObjectiveHostAction({}, {}, { actionType: 'completePublicObjective', objectiveId: 'x' });
  host.change();
  host.release();
  await action;
  assert.deepEqual(host.responses, [200]);
  assert.deepEqual(host.stored().eliminatedIds, ['a']);
  assert.equal(host.stored().objectives, 1);
});

test('host polling and old session snapshots cannot undo an elimination on the server', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  const id = await server.addPlayer('Alice');
  const oldSnapshot = (await server.request('/api/session')).data;

  const polls = Array.from({ length: 10 }, () => server.request('/api/host/state'));
  const elimination = await server.request('/api/player-elimination', { playerId: id, eliminated: true });
  assert.equal(elimination.status, 200);
  await Promise.all(polls);
  await server.request('/api/session', { ...oldSnapshot, eliminatedIds: [] });

  assert.deepEqual((await server.request('/api/session')).data.eliminatedIds, [id]);
  assert.equal((await server.request('/api/control', { id, selectedValue: 5 })).data.result.eliminated, true);

  await server.request('/api/player-elimination', { playerId: id, eliminated: false });
  assert.deepEqual((await server.request('/api/session')).data.eliminatedIds, [], 'rejoining still works');
  await server.request('/api/player-elimination', { playerId: id, eliminated: true });
  await server.request('/api/session/reset', {});
  assert.deepEqual((await server.request('/api/session')).data.eliminatedIds, [], 'a game reset still clears eliminations');
});

test('a round respects an elimination made in another tab', async () => {
  const players = ['a', 'b'].map(id => ({ id, name: id, enabled: true, devices: [{ provider: 'openshock', id: `shock-${id}`, enabled: true, online: true }] }));
  const game = await createBrowserGame({ players });
  game.state.eliminatedIds = ['a'];
  game.state.pendingRoundModifiers = [{ id: 'mod', type: 'guaranteedPickNextRound', targetPlayerId: 'a' }];
  await game.run('spinRound()');
  assert.deepEqual(game.controls, ['b']);
});
