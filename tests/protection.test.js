'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createBrowserGame } = require('./helpers/browser-game');

const makePlayers = ids => ids.map(id => ({ id, name: id.toUpperCase(), enabled: true, devices: [{ provider: 'openshock', id: `shock-${id}`, name: id, enabled: true, online: true }] }));
const shield = id => ({ id: `shield-${id}`, type: 'shieldNextRound', targetPlayerId: id });
const immunity = id => ({ id: `immunity-${id}`, type: 'immunityNextRound', targetPlayerId: id });
const pick = id => ({ id: `pick-${id}`, type: 'guaranteedPickNextRound', targetPlayerId: id });

async function play({ mods, effects = null, event = null, session = {}, config = {}, ids = ['a', 'b'], choose = 0 }) {
  const game = await createBrowserGame({
    players: makePlayers(ids), session: { pendingRoundModifiers: mods, ...session },
    eventCards: effects ? [{ id: 'card', title: 'Card', effects }] : [],
    config: { eventCards: { enabled: Boolean(effects), chancePercent: 100, displayDurationMs: 0 }, ...config }
  });
  game.context.choiceButtons = (options, onPick) => onPick(options[choose]);
  if (event) game.hooks.event = event;
  await game.run('spinRound()');
  return { game, used: game.requests.filter(item => item.route === '/api/round-modifiers/consume').flatMap(item => item.body.ids) };
}

test('Shield and Immunity block every way to become a target', async () => {
  const guard = { id: 'guard', type: 'bodyguardNextRound', targetPlayerId: 'b', bodyguardPlayerId: 'a' };
  const routes = {
    'shock all': { effects: [{ type: 'forceAllTargets' }], hits: ['b'] },
    'guaranteed pick': { mods: [pick('a')], hits: [] },
    'previous target card': { effects: [{ type: 'forcePreviousTarget' }], session: { lastSelectedTargetIds: ['a'] }, hits: [] },
    'extra random target': { mods: [pick('b')], effects: [{ type: 'doubleTarget' }], hits: ['b'] },
    'chosen by another player': { mods: [pick('b')], effects: [{ type: 'mutualDestruction' }], hits: ['b'] },
    volunteer: { mods: [pick('b'), { id: 'volunteer', type: 'volunteerNextRound', playerId: 'a' }], hits: ['b'] },
    'bodyguard redirect': { mods: [pick('b'), guard], hits: [] }
  };
  for (const protection of [shield, immunity]) {
    for (const [name, { mods = [], hits, ...options }] of Object.entries(routes)) {
      const { game, used } = await play({ mods: [protection('a'), ...mods], ...options });
      assert.deepEqual(game.controls, hits, `${protection.name}: ${name}`);
      assert.ok(used.includes(`${protection.name}-a`), `${protection.name} used: ${name}`);
    }
  }
});

test('Shield lasts one round; Immunity waits until it blocks a hit', async () => {
  assert.deepEqual((await play({ mods: [shield('a'), pick('b')] })).used.sort(), ['pick-b', 'shield-a']);
  assert.deepEqual((await play({ mods: [immunity('a'), pick('b')] })).used, ['pick-b']);
  assert.deepEqual((await play({ mods: [immunity('a'), shield('a'), pick('a')] })).used.sort(), ['pick-a', 'shield-a'], 'Shield goes first');
});

test('only the Immunity that blocked something is used up', async () => {
  assert.deepEqual((await play({ mods: [immunity('a'), immunity('b'), pick('a')] })).used.sort(), ['immunity-a', 'pick-a']);
});

test('a round where everyone is shielded ends cleanly and uses the Shields', async () => {
  const { game, used } = await play({ ids: ['a'], mods: [shield('a')] });
  assert.deepEqual(game.controls, []);
  assert.deepEqual(used, ['shield-a']);
  assert.match(game.element('mainResult').textContent, /SHIELD/);
  assert.equal(game.run('playerStats.a.shocked'), 0);
  assert.equal(game.element('spinBtn').disabled, false);
});

test('a blocked hit keeps the Curse and Mercy of that player', async () => {
  const curse = { id: 'curse', type: 'curseNextRound', targetPlayerId: 'a', valueOffset: 10 };
  assert.equal((await play({ mods: [shield('a'), pick('a'), curse] })).used.includes('curse'), false);
});

test('a Shield is kept when the round fails because no device responded', async () => {
  const game = await createBrowserGame({ players: makePlayers(['a', 'b']), session: { pendingRoundModifiers: [shield('a'), pick('b')] } });
  game.hooks.control = () => ({ delivery: { status: 'failed', failures: [{ name: 'x', reason: 'offline' }] } });
  await game.run('spinRound()');
  assert.equal(game.requests.some(item => item.route === '/api/round-modifiers/consume'), false);
});

test('the page sends protected players to event cards and uses Immunity that blocked one', async () => {
  const effects = [{ type: 'suppressNormalActivation' }, { type: 'activateRandomShockPlayers' }];
  let sent;
  const { game, used } = await play({
    mods: [immunity('a'), pick('b')], effects,
    event: body => { sent = body; return { blockedPlayerIds: ['a'], delivery: { players: [], skipped: false, failures: [] } }; }
  });
  assert.deepEqual(sent.protectedPlayerIds, ['a']);
  assert.deepEqual(used.sort(), ['immunity-a', 'pick-b']);
  assert.match(game.element('mainResult').textContent, /PROTECTED/);
});

test('server event effects never activate protected players', async () => {
  const activated = [];
  const players = ['a', 'b'].map(id => ({ id, name: id, enabled: true, devices: ['openshock', 'intiface'].map(provider => ({ provider, id: `${provider}-${id}`, enabled: true, online: true })) }));
  const context = {
    console, setTimeout, clearTimeout, clampInt: Number, clampPercent: Number, safety: () => ({}), gameIntifaceConfig: () => ({}),
    readSessionState: () => ({}), assertOutputRunActive() {}, getConfiguredPlayers: async () => players
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../server/modules/event-device-effects.js'), 'utf8'), context);
  context.activateEventPlayer = async player => { activated.push(player.id); return { playerId: player.id }; };
  const run = async (effect, protectedPlayerIds = ['a']) => {
    activated.length = 0;
    const result = await context.runEventDeviceEffects({ effects: [effect], targetPlayerIds: ['a', 'b'], protectedPlayerIds, rolledValue: 40, shockDurationMs: 100 }, { waitForSequences: true });
    return { activated: [...activated].sort(), blocked: [...result.blockedPlayerIds].sort() };
  };
  for (const type of ['activateTargetDevices', 'activateTargetShocks', 'activateAllToys']) assert.deepEqual(await run({ type }), { activated: ['b'], blocked: ['a'] }, type);
  assert.deepEqual(await run({ type: 'sequencePlayers', count: 2, delayMs: 250 }), { activated: ['b'], blocked: ['a'] });
  assert.deepEqual(await run({ type: 'activateRandomShockPlayers', count: 1 }), { activated: ['b'], blocked: [] }, 'a random effect picks someone else');
  assert.deepEqual(await run({ type: 'activateRandomShockPlayers', count: 1 }, ['a', 'b']), { activated: [], blocked: ['a', 'b'] });
});
