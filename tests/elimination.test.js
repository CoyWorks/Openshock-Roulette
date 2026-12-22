'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createBrowserGame } = require('./helpers/browser-game');

const players = ['a', 'b'].map(id => ({ id, name: id.toUpperCase(), enabled: true, devices: [{ provider: 'openshock', id: `shock-${id}`, name: id, enabled: true, online: true }] }));
const modifier = (type, extra) => ({ id: `mod-${type}`, type, ...extra });

test('eliminated players cannot be reached through pending modifiers', async () => {
  for (const mod of [
    modifier('guaranteedPickNextRound', { targetPlayerId: 'a' }),
    modifier('volunteerNextRound', { playerId: 'a' }),
    modifier('bodyguardNextRound', { bodyguardPlayerId: 'a', targetPlayerId: 'b' })
  ]) {
    const game = await createBrowserGame({ players, session: { eliminatedIds: ['a'], pendingRoundModifiers: [mod] } });
    await game.run('spinRound()');
    assert.deepEqual(game.controls, ['b'], mod.type);
  }
});

test('a guaranteed pick for an eliminated player is discarded instead of waiting for their return', async () => {
  const game = await createBrowserGame({ players, session: { eliminatedIds: ['a'], pendingRoundModifiers: [modifier('guaranteedPickNextRound', { targetPlayerId: 'a' })] } });
  await game.run('spinRound()');
  const consumed = game.requests.filter(item => item.route === '/api/round-modifiers/consume').flatMap(item => item.body.ids);
  assert.deepEqual(consumed, ['mod-guaranteedPickNextRound']);
});

test('event cards that reuse the previous target skip eliminated players', async () => {
  for (const type of ['forcePreviousTarget', 'forceLastShockedTarget']) {
    const game = await createBrowserGame({
      players, eventCards: [{ id: 'card', title: 'Card', effects: [{ type }] }],
      config: { eventCards: { enabled: true, chancePercent: 100, displayDurationMs: 0 } },
      session: { eliminatedIds: ['a'], lastSelectedTargetIds: ['a'], lastShockedTargetIds: ['a'] }
    });
    await game.run('spinRound()');
    assert.deepEqual(game.controls, ['b'], type);
  }
});

test('eliminating the target mid-round prevents the hit and ends the round without statistics', async () => {
  const game = await createBrowserGame({ players, session: { pendingRoundModifiers: [modifier('guaranteedPickNextRound', { targetPlayerId: 'a' })] } });
  let done = false;
  game.hooks.sleep = async () => { if (!done) { done = true; await game.eliminate('a'); } };
  await game.run('spinRound()');
  assert.deepEqual(game.controls, []);
  assert.equal(game.run('playerStats.a.selected'), 0);
  assert.equal(game.requests.some(item => item.route === '/api/round-result'), false);
  assert.match(game.element('mainResult').textContent, /without output/);
  assert.deepEqual(game.requests.find(item => item.route === '/api/player-elimination').body, { playerId: 'a', eliminated: true }, 'opt-out is sent immediately');
});

test('eliminating a player between a hit and its double hit prevents the second hit', async () => {
  const game = await createBrowserGame({
    players, session: { pendingRoundModifiers: [modifier('guaranteedPickNextRound', { targetPlayerId: 'a' })] },
    config: { game: { hiddenDoubleHitChancePercent: 100, escalationEnabled: false } }
  });
  game.hooks.sleep = async () => { if (game.controls.length === 1) await game.eliminate('a'); };
  await game.run('spinRound()');
  assert.deepEqual(game.controls, ['a']);
  assert.equal(game.run('playerStats.a.shocked'), 1, 'the first hit did happen');
});

test('a hit refused by the server is not recorded', async () => {
  const game = await createBrowserGame({ players: [players[0]] });
  game.hooks.control = () => ({ ok: false, eliminated: true });
  await game.run('spinRound()');
  assert.equal(game.run('playerStats.a.shocked'), 0);
});

function server({ eliminatedIds = [] } = {}) {
  const sent = [];
  let state = { eliminatedIds };
  const player = { id: 'a', name: 'A', enabled: true, devices: [
    { provider: 'openshock', id: 'shock-a', name: 'Shock', enabled: true, intensityMultiplier: 100 },
    { provider: 'intiface', id: 'toy-a', name: 'Toy', enabled: true, mappingReady: true, intensityMultiplier: 100 }
  ] };
  const context = {
    console, setTimeout, clearTimeout,
    clampInt: (n, min, max) => Math.max(min, Math.min(max, Math.round(Number(n) || 0))),
    clampPercent: n => Math.max(0, Math.min(100, Number(n ?? 100))),
    safety: () => ({ serverMaxShockIntensity: 99, serverMaxVibrateIntensity: 100, minDurationMs: 100, maxDurationMs: 1000, defaultDurationMs: 100 }),
    readConfig: () => ({}), readSessionState: () => JSON.parse(JSON.stringify(state)), writeSessionState: next => { state = next; },
    findConfiguredPlayerByIdSync: id => id === 'a' ? player : null, resolveConfiguredPlayer: async () => player, getConfiguredPlayers: async () => [player],
    debugState: { counters: { shockCommands: 0, stopCommands: 0 } },
    requestOpenShock: async (_method, _path, body) => { sent.push(body.shocks[0].type); return { statusCode: 200 }; }
  };
  vm.createContext(context);
  for (const file of ['game-activation.js', 'event-device-effects.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../server/modules', file), 'utf8'), context);
  context.startGameToyRun = () => { sent.push('Toy'); return { ok: true, started: true }; };
  return { context, sent, player, state: () => state };
}

test('server refuses game, host and event output for eliminated players but still allows Stop', async () => {
  const { context, sent, player } = server({ eliminatedIds: ['a'] });
  const result = await context.activateGamePlayer({ playerId: 'a', rolledValue: 40 });
  assert.equal(result.ok, false);
  assert.equal(result.eliminated, true);
  await assert.rejects(context.controlHostDevice({ playerId: 'a', provider: 'openshock', deviceId: 'shock-a', mode: 'shock', intensity: 10 }), /eliminated/);
  assert.equal((await context.activateEventPlayer(player, { rolledValue: 40 })).eliminated, true);
  assert.deepEqual(sent, []);
  await context.controlHostDevice({ playerId: 'a', provider: 'openshock', deviceId: 'shock-a', mode: 'stop' });
  assert.deepEqual(sent, ['Stop']);
});

test('eliminating a player is saved and stops their devices; Toys do not start afterwards', async () => {
  const { context, sent, state } = server();
  const request = context.requestOpenShock;
  let eliminated;
  context.requestOpenShock = async (...args) => {
    const response = await request(...args);
    if (args[2].shocks[0].type === 'Shock') eliminated = await context.setPlayerElimination({ playerId: 'a', eliminated: true });
    return response;
  };
  await context.activateGamePlayer({ playerId: 'a', rolledValue: 40 });
  assert.deepEqual(sent, ['Shock', 'Stop']);
  assert.equal(eliminated.stopFailed, false);
  assert.deepEqual([...state().eliminatedIds], ['a']);
  await context.setPlayerElimination({ playerId: 'a', eliminated: false });
  assert.deepEqual([...state().eliminatedIds], []);
  await assert.rejects(context.setPlayerElimination({ playerId: 'nobody', eliminated: true }), /Unknown player/);
});
