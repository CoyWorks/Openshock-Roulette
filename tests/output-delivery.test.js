'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createBrowserGame } = require('./helpers/browser-game');

const players = ['a', 'b'].map(id => ({ id, name: id.toUpperCase(), enabled: true, devices: [{ provider: 'openshock', id: `shock-${id}`, name: id, enabled: true, online: true }] }));
const failure = { name: 'Collar', reason: 'OpenShock returned HTTP 500' };
const sent = (status, appliedValue = 20) => ({ appliedValue, delivery: { status, failures: ['failed', 'partial'].includes(status) ? [failure] : [] } });
const guarantee = id => ({ id: `guarantee-${id}`, type: 'guaranteedPickNextRound', targetPlayerId: id });
const consumed = game => game.requests.filter(item => item.route === '/api/round-modifiers/consume').flatMap(item => item.body.ids);
const results = game => game.requests.filter(item => item.route === '/api/round-result').map(item => item.body);

test('a round without any response does not count and keeps the tokens', async () => {
  const curse = { id: 'curse', type: 'curseNextRound', targetPlayerId: 'a', valueOffset: 10 };
  const chaos = { id: 'chaos', type: 'chaosNextRound', playerId: 'b', targetPlayerId: 'b' };
  const game = await createBrowserGame({ players, session: { pendingRoundModifiers: [guarantee('a'), curse, chaos] } });
  game.hooks.control = () => sent('failed');
  await game.run('spinRound()');
  assert.deepEqual(game.controls, ['a'], 'a failed activation is never repeated');
  assert.deepEqual(consumed(game), []);
  assert.deepEqual(results(game), []);
  assert.equal(game.run('playerStats.a.shocked + playerStats.a.selected + playerStats.a.totalIntensity'), 0);
  assert.equal(game.run('roundNumber'), 1, 'escalation does not increase');
  assert.match(game.element('mainResult').textContent, /does not count/);
  assert.match(game.element('outputWarning').textContent, /A - Collar: OpenShock returned HTTP 500/);
  assert.equal(game.element('outputWarning').hidden, false);

  game.hooks.control = () => sent('delivered');
  await game.run('spinRound()');
  assert.deepEqual(consumed(game).sort(), ['chaos', 'curse', 'guarantee-a'], 'the kept tokens work in the next round');
  assert.equal(game.element('outputWarning').hidden, true);
});

test('one responding device is enough for a hit, but the failed device is reported', async () => {
  const game = await createBrowserGame({ players, session: { pendingRoundModifiers: [guarantee('a')] } });
  game.hooks.control = () => sent('partial');
  await game.run('spinRound()');
  assert.equal(game.run('playerStats.a.shocked'), 1);
  assert.deepEqual(consumed(game), ['guarantee-a']);
  assert.match(game.element('outputWarning').textContent, /Collar/);
});

test('one failing player does not affect the others, and only keeps their own tokens', async () => {
  const game = await createBrowserGame({ players, session: { pendingRoundModifiers: [guarantee('a'), guarantee('b')] } });
  game.hooks.control = body => sent(body.id === 'a' ? 'failed' : 'delivered');
  await game.run('spinRound()');
  assert.deepEqual(game.controls, ['a', 'b']);
  assert.deepEqual(consumed(game), ['guarantee-b']);
  assert.deepEqual(results(game)[0].targets.map(item => item.playerId), ['b']);
  assert.equal(game.run('playerStats.a.shocked'), 0);
  assert.equal(game.run('playerStats.b.shocked'), 1);
  assert.equal(game.run('roundNumber'), 2);
});

test('a player at 0% power is not hit, but this is not a failure', async () => {
  const game = await createBrowserGame({ players, session: { pendingRoundModifiers: [guarantee('a')] } });
  game.hooks.control = () => sent('skipped', 0);
  await game.run('spinRound()');
  assert.equal(game.run('playerStats.a.shocked'), 0);
  assert.deepEqual(consumed(game), ['guarantee-a'], 'the pick must not return every round');
  assert.equal(game.element('outputWarning').hidden, true);
});

test('a card that replaces normal output only counts when its device effects worked', async () => {
  const card = { id: 'card', title: 'Card', effects: [{ type: 'suppressNormalActivation' }, { type: 'activateTargetShocks' }] };
  for (const [delivery, counts] of [[{ delivered: true, failures: [] }, true], [{ delivered: false, failures: [{ playerName: 'A', failures: [failure] }] }, false]]) {
    const game = await createBrowserGame({
      players: [players[0]], eventCards: [card], config: { eventCards: { enabled: true, chancePercent: 100, displayDurationMs: 0 } },
      session: { pendingRoundModifiers: [guarantee('a')] }
    });
    game.hooks.event = () => ({ delivery });
    await game.run('spinRound()');
    assert.deepEqual(game.controls, []);
    assert.equal(results(game).length, counts ? 1 : 0);
    assert.equal(consumed(game).length, counts ? 1 : 0);
  }
});

function server() {
  const shock = { provider: 'openshock', id: 's', name: 'Collar', enabled: true, intensityMultiplier: 100 };
  const toy = { provider: 'intiface', id: 't', name: 'Toy', enabled: true, intensityMultiplier: 100 };
  const player = { id: 'a', name: 'A', enabled: true, devices: [shock, toy] };
  const context = {
    console: { ...console, warn() {} }, setTimeout, clearTimeout,
    clampInt: (n, min, max) => Math.max(min, Math.min(max, Math.round(Number(n) || 0))),
    clampPercent: n => Math.max(0, Math.min(100, Number(n ?? 100))),
    safety: () => ({ serverMaxShockIntensity: 99, serverMaxVibrateIntensity: 100, minDurationMs: 100, maxDurationMs: 1000, defaultDurationMs: 100 }),
    readConfig: () => ({}), readSessionState: () => ({}), resolveConfiguredPlayer: async () => player, getConfiguredPlayers: async () => [player],
    debugState: { counters: { shockCommands: 0, stopCommands: 0 } }
  };
  vm.createContext(context);
  for (const file of ['game-activation.js', 'event-device-effects.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../server/modules', file), 'utf8'), context);
  return { context, player, shock, toy };
}

test('server reports the delivery per device', async () => {
  const accepted = async () => ({ statusCode: 200 });
  const refused = async () => ({ statusCode: 500 });
  const timeout = async () => { throw new Error('OpenShock request timed out after 2500ms'); };
  const toyOk = { ok: true, started: true, maxPowerPercent: 40 };
  const toyOffline = { ok: false, reason: 'Toy disconnected' };
  const toyDisabled = { ok: false, skipped: true, disabled: true, reason: 'Intiface is disabled' };
  for (const [name, openshock, toyResult, power, status, failed] of [
    ['all accepted', accepted, toyOk, 100, 'delivered', []],
    ['Shock refused', refused, toyOk, 100, 'partial', ['s']],
    ['Toy offline', accepted, toyOffline, 100, 'partial', ['t']],
    ['both failed', timeout, toyOffline, 100, 'failed', ['s', 't']],
    ['Toy play switched off', accepted, toyDisabled, 100, 'delivered', []],
    ['only 0% power', accepted, toyDisabled, 0, 'skipped', []]
  ]) {
    const { context, shock } = server();
    shock.intensityMultiplier = power;
    context.requestOpenShock = openshock;
    context.startGameToyRun = () => toyResult;
    const { delivery } = await context.activateGamePlayer({ playerId: 'a', rolledValue: 40 });
    assert.equal(delivery.status, status, name);
    assert.deepEqual([...delivery.failures].map(item => item.id), failed, name);
    assert.equal(context.lastOutputDeviceAttempt('openshock', 's').success, power > 0 && openshock === accepted, name);
    if (openshock === timeout) assert.match(delivery.failures[0].reason, /may still have been delivered/);
  }
});

test('event effects report failures and show them in the device status', async () => {
  const { context } = server();
  context.requestOpenShock = async () => ({ statusCode: 500 });
  context.startGameToyRun = () => ({ ok: false, reason: 'Toy disconnected' });
  const effects = [{ type: 'activateTargetDevices' }];
  const failed = await context.runEventDeviceEffects({ effects, targetPlayerIds: ['a'], rolledValue: 40 });
  assert.equal(failed.delivery.delivered, false);
  assert.equal(failed.delivery.failures[0].failures.length, 2);
  assert.equal(context.lastOutputDeviceAttempt('openshock', 's').source, 'event');
  context.requestOpenShock = async () => ({ statusCode: 200 });
  assert.equal((await context.runEventDeviceEffects({ effects, targetPlayerIds: ['a'], rolledValue: 40 })).delivery.delivered, true);
});

test('a refused command keeps other devices available; an API failure rechecks them soon', async () => {
  const observed = [];
  let statusCode = 404;
  const context = {
    console, Date, Buffer, TOKEN: 'test', API_HOST: 'x', USER_AGENT: 'x', process: { env: {} },
    clampInt: (n, min, max) => Math.max(min, Math.min(max, Number(n))), normalizeSafety: () => ({ minDurationMs: 100, maxDurationMs: 1000, serverMaxShockIntensity: 99, serverMaxVibrateIntensity: 100 }),
    readConfig: () => ({}), logOpenShockCall() {}, observeOpenShockPresence: ok => observed.push(ok),
    debugState: { counters: {}, openShockDurations: [] },
    https: { request: (_options, onResponse) => ({
      setTimeout() {}, on() {}, write() {},
      end() { const handlers = {}; onResponse({ statusCode, on: (name, handler) => { handlers[name] = handler; } }); handlers.end(); }
    }) }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../server/modules/openshock.js'), 'utf8'), context);
  const control = () => context.requestOpenShock('POST', '/2/shockers/control', { shocks: [{ id: 's', type: 'Vibrate', intensity: 1, duration: 100 }] });
  context.shockerCache.expiresAt = Date.now() + 30000;
  await control();
  assert.deepEqual(observed, [true]);
  assert.ok(context.shockerCache.expiresAt > Date.now() + 20000);
  for (statusCode of [401, 500]) {
    context.shockerCache.expiresAt = Date.now() + 30000;
    await control();
    assert.equal(observed.at(-1), false, String(statusCode));
    assert.ok(context.shockerCache.expiresAt <= Date.now() + 2000);
  }
});
