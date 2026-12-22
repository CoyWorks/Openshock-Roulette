'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createBrowserGame } = require('./helpers/browser-game');

const players = ['a', 'b'].map(id => ({ id, name: id.toUpperCase(), enabled: true, devices: [{ provider: 'openshock', id: `shock-${id}`, name: id, enabled: true, online: true }] }));
const pick = id => ({ id: `pick-${id}`, type: 'guaranteedPickNextRound', targetPlayerId: id });
const curse = id => ({ id: `curse-${id}`, type: 'curseNextRound', targetPlayerId: id, valueOffset: 10 });
const mercy = id => ({ id: `mercy-${id}`, type: 'mercyNextRound', targetPlayerId: id, capFateMax: 'medium' });
const blessing = id => ({ id: `blessing-${id}`, type: 'blessingNextRound', targetPlayerId: id, capFateMax: 'medium', valueOffset: -10 });
const fate = value => [
  { key: 'medium', name: 'Medium', min: Math.min(value, 60), max: 60, weight: value <= 60 ? 10 : 0, enabled: true },
  { key: 'high', name: 'High', min: value, max: value, weight: value > 60 ? 10 : 0, enabled: true }
];

async function play({ mods, roll = 40, effects = null, hits = null }) {
  const game = await createBrowserGame({
    players, session: { pendingRoundModifiers: mods }, eventCards: effects ? [{ id: 'card', title: 'Card', effects }] : [],
    config: { fateWheel: fate(roll), eventCards: { enabled: Boolean(effects), chancePercent: 100, displayDurationMs: 0 }, ...(hits ? { game: { hiddenDoubleHitChancePercent: 100, escalationEnabled: false } } : {}) }
  });
  game.context.randInt = min => Number(min); // Always roll the lowest value of the range.
  await game.run('spinRound()');
  const sent = game.requests.filter(item => item.route === '/api/control').map(item => [item.body.id, item.body.selectedValue]);
  return { game, sent };
}

test('a Curse, Blessing or Mercy only changes the value of its own player', async () => {
  assert.deepEqual((await play({ mods: [pick('a'), pick('b'), curse('a')] })).sent, [['a', 50], ['b', 40]]);
  assert.deepEqual((await play({ mods: [pick('a'), pick('b'), blessing('a')] })).sent, [['a', 30], ['b', 40]]);
  assert.deepEqual((await play({ mods: [pick('a'), pick('b'), mercy('a')], roll: 80 })).sent, [['a', 60], ['b', 80]]);
});

test('Mercy is a hard limit, also with a Curse or Power Surge', async () => {
  assert.deepEqual((await play({ mods: [pick('a'), mercy('a'), curse('a')], roll: 60 })).sent, [['a', 60]]);
  assert.deepEqual((await play({ mods: [pick('a'), pick('b'), mercy('a'), curse('a')], roll: 80 })).sent, [['a', 60], ['b', 80]]);
  assert.deepEqual((await play({ mods: [pick('a'), mercy('a')], roll: 60, effects: [{ type: 'valueOffset', offset: 15 }] })).sent, [['a', 60]]);
});

test('a cap from an event card limits every player', async () => {
  const { sent } = await play({ mods: [pick('a'), pick('b'), curse('a')], roll: 60, effects: [{ type: 'capFateCategory', value: 'medium' }] });
  assert.deepEqual(sent, [['a', 60], ['b', 60]]);
});

test('double hits, statistics, the round result and the screen use the same value', async () => {
  const { game, sent } = await play({ mods: [pick('a'), pick('b'), curse('a')], hits: 2 });
  assert.deepEqual(sent, [['a', 50], ['b', 40], ['a', 50], ['b', 40]]);
  assert.equal(game.run('playerStats.a.totalIntensity'), 50);
  assert.equal(game.run('playerStats.b.totalIntensity'), 40);
  const { targets } = game.requests.find(item => item.route === '/api/round-result').body;
  assert.deepEqual(targets.map(item => item.rolledValue), [50, 40]);
  assert.match(game.element('mainResult').textContent, /A: 50, B: 40/);
});

test('a Curse stays available when its player is replaced by a bodyguard', async () => {
  const guard = { id: 'guard', type: 'bodyguardNextRound', targetPlayerId: 'a', bodyguardPlayerId: 'b' };
  const { game, sent } = await play({ mods: [pick('a'), curse('a'), guard] });
  assert.deepEqual(sent, [['b', 40]]);
  const used = game.requests.filter(item => item.route === '/api/round-modifiers/consume').flatMap(item => item.body.ids);
  assert.equal(used.includes('curse-a'), false);
});

test('event cards use the personal value of a target and the round value for others', async () => {
  const { game } = await play({ mods: [pick('a'), curse('a')], effects: [{ type: 'suppressNormalActivation' }, { type: 'activateTargetShocks' }] });
  const { body } = game.requests.find(item => item.route === '/api/event-effects/run');
  assert.equal(body.rolledValue, 40);
  assert.deepEqual(body.rolledValueByPlayerId, { a: 50 });

  const used = [];
  const context = {
    console, setTimeout, clearTimeout, clampInt: (n, min, max) => Math.max(min, Math.min(max, Number(n))), clampPercent: Number,
    safety: () => ({}), gameIntifaceConfig: () => ({}), readSessionState: () => ({}), assertOutputRunActive() {}, getConfiguredPlayers: async () => players,
    activateOpenShockDevices: async (player, _devices, options) => { used.push([player.id, options.rolledValue]); return { ok: true, devices: [] }; }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../server/modules/event-device-effects.js'), 'utf8'), context);
  for (const effect of [{ type: 'activateRandomShockPlayers', count: 2 }, { type: 'sequencePlayers', provider: 'shock', count: 2, delayMs: 250 }]) {
    used.length = 0;
    await context.runEventDeviceEffects({ effects: [effect], targetPlayerIds: ['a'], rolledValue: 40, rolledValueByPlayerId: { a: 50 }, shockDurationMs: 100 }, { waitForSequences: true });
    assert.deepEqual(used.sort(), [['a', 50], ['b', 40]], effect.type);
  }
});
