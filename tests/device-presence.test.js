'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createDevicePresence } = require('../server/device-presence');

test('generations reject old work after reconnect; unaffected devices remain usable', () => {
  let now = 1000;
  const cancelled = [];
  const registry = createDevicePresence({ now: () => now, onInvalidate: (...args) => cancelled.push(args) });
  registry.update('intiface', 'a', 'online', '', 7);
  registry.update('intiface', 'b', 'online', '', 8);
  const captured = registry.snapshot();
  registry.update('intiface', 'a', 'online', '', 7);
  assert.equal(registry.allowed('intiface', 'a', captured), true);
  registry.update('intiface', 'a', 'offline', 'Removed');
  now += 100;
  registry.update('intiface', 'a', 'online', '', 7);
  assert.equal(registry.allowed('intiface', 'a', captured), false);
  assert.equal(registry.allowed('intiface', 'b', captured), true);
  assert.equal(registry.allowed('intiface', 'a', registry.snapshot()), true);
  assert.equal(cancelled.length, 2);
  assert.equal(registry.transitions.length, 1, 'fast transitions collapse to one notification');
});

function runtime() {
  const raw = { DeviceIndex: 7, OSRGeneration: 1, DeviceName: 'Toy A', DeviceMessages: {} };
  const shock = { provider: 'openshock', id: 'shock', name: 'Collar', enabled: true, intensityMultiplier: 50 };
  const toy = { provider: 'intiface', id: 'Toy A', name: 'Toy A', enabled: true, intensityMultiplier: 40, preferredTemplate: 'all-steady' };
  const player = { id: 'p1', name: 'Player', enabled: true, devices: [shock, toy] };
  const sent = [];
  let devices = [raw];
  const cache = { profiles: { 'Toy A': { featureRoles: { motor: 'main' } } } };
  const ctx = {
    console, setTimeout, clearTimeout, fs, path, require: name => name === './device-presence' ? { createDevicePresence } : require(name),
    APP_ROOT: path.resolve(__dirname, '..'), readPlayerSetup: () => ({ players: [player] }),
    readPlayerSetupIntifaceCache: () => cache, readSessionState: () => ({}),
    stableIntifaceDeviceKey: d => d.DeviceName, stableIntifaceFeatureKey: () => 'motor',
    intifaceDeviceFeaturesForSetup: () => [{ command: 'ScalarCmd', featureIndex: 0, actuatorType: 'Vibrate' }],
    clampPercent: n => Math.max(0, Math.min(100, Number(n ?? 100))), clampInt: (n, min, max) => Math.max(min, Math.min(max, Math.round(Number(n)))),
    readConfig: () => ({ intiface: { enabled: true, gameIntegrationEnabled: true, game: { minDurationMs: 100, maxDurationMs: 100 } } }),
    safety: () => ({ defaultDurationMs: 100, minDurationMs: 100, maxDurationMs: 1000, serverMaxShockIntensity: 99, serverMaxVibrateIntensity: 100 }),
    intifaceService: { snapshot: () => ({ ready: true, state: 'ready', devices }), sendRaw: async messages => { sent.push(messages); } },
    getConfiguredPlayers: async () => [player], resolveConfiguredPlayer: async () => player,
    debugState: { counters: { shockCommands: 0, stopCommands: 0 } },
    requestOpenShock: async (_method, _url, body) => { sent.push(body); return { statusCode: 200 }; }
  };
  vm.createContext(ctx);
  for (const file of ['game-activation.js','device-presence.js','event-device-effects.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../server/modules', file), 'utf8'), ctx);
  ctx.observeOpenShockPresence(true, [{ id: 'shock' }]);
  return { ctx, player, raw, toy, shock, sent, cache, setDevices: next => { devices = next; ctx.syncDevicePresence(); } };
}

test('hardware refresh is read-only; unmapped and ambiguous Toys block, offline and zero output warn', () => {
  const r = runtime();
  assert.equal(r.ctx.hardwarePreflight([r.player]).status, 'ready');
  r.setDevices([]);
  assert.equal(r.ctx.hardwarePreflight([r.player]).status, 'warnings');
  r.setDevices([r.raw, { ...r.raw, DeviceIndex: 8 }]);
  assert.equal(r.ctx.hardwarePreflight([r.player]).status, 'blocked');
  r.setDevices([r.raw]);
  r.cache.profiles['Toy A'].featureRoles = {};
  assert.equal(r.ctx.hardwarePreflight([r.player]).status, 'blocked');
  r.cache.profiles['Toy A'].featureRoles = { motor: 'main' };
  r.toy.intensityMultiplier = 0;
  assert.equal(r.ctx.hardwarePreflight([r.player]).status, 'warnings');
  assert.equal(r.sent.length, 0, 'status checks must never activate or stop hardware');
});

test('API failures become unknown; recovery and an empty device list cannot replay old work', () => {
  const { ctx, shock } = runtime();
  const token = ctx.beginOutputRun();
  ctx.observeOpenShockPresence(false);
  assert.equal(ctx.presence.entries.get('openshock:shock').status, 'unknown');
  ctx.observeOpenShockPresence(true, [{ id: 'shock' }]);
  assert.equal(ctx.presenceDeviceAllowed(shock, token), false);
  assert.equal(ctx.presenceDeviceAllowed(shock, ctx.beginOutputRun()), true);
  ctx.observeOpenShockPresence(true, []);
  assert.equal(ctx.presenceDeviceAllowed(shock), false);
});

test('reconnect during a mixed activation cancels only the affected Toy', async () => {
  const r = runtime();
  let release;
  r.ctx.requestOpenShock = async () => { await new Promise(resolve => { release = resolve; }); return { statusCode: 200 }; };
  const run = r.ctx.activateGamePlayer({ playerId: 'p1', rolledValue: 30 });
  await new Promise(resolve => setImmediate(resolve));
  r.setDevices([]); r.setDevices([{ ...r.raw, OSRGeneration: 2 }]);
  release();
  const result = await run;
  assert.equal(result.providers.openshock.ok, true);
  assert.equal(result.providers.intiface[0].skipped, true);
  assert.equal(r.sent.length, 0);
});

test('active template never sends another step or stop to a reused index', async () => {
  const r = runtime();
  const result = r.ctx.startGameToyRun(r.toy, { rolledValue: 30, mode: 'normal', shockDurationMs: 100 });
  assert.equal(result.started, true);
  assert.equal(r.sent.length, 1);
  r.setDevices([]); r.setDevices([{ ...r.raw, DeviceName: 'Different Toy' }]);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(r.sent.length, 1, 'old template must not stop or activate the replacement');
});

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const stops = r => r.sent.filter(message => message.StopDeviceCmd).length;
function startLongRun(r) {
  assert.equal(r.ctx.startGameToyRun(r.toy, { rolledValue: 30, mode: 'normal', shockDurationMs: 100, durationMsOverride: 5000 }).started, true);
}

test('changing, disabling or removing a Toy during a run stops it', async () => {
  const changes = {
    multiplier: r => { r.toy.intensityMultiplier = 10; },
    template: r => { r.toy.preferredTemplate = 'soft-wave'; },
    roles: r => { r.cache.profiles['Toy A'].featureRoles = { motor: 'ignore' }; },
    'device disabled': r => { r.toy.enabled = false; },
    'player disabled': r => { r.player.enabled = false; },
    unassigned: r => { r.player.devices = [r.shock]; }
  };
  for (const [name, change] of Object.entries(changes)) {
    const r = runtime();
    startLongRun(r);
    change(r);
    r.ctx.syncDevicePresence();
    await wait(400);
    assert.equal(stops(r), 1, name);
    assert.ok(r.sent.at(-1).StopDeviceCmd, `${name}: the stop must be the last command`);
  }
});

test('an old run does not stop a newer run or a new connection', async () => {
  const newer = runtime();
  startLongRun(newer);
  newer.toy.intensityMultiplier = 10;
  newer.ctx.syncDevicePresence();
  startLongRun(newer);
  await wait(400);
  assert.equal(stops(newer), 0);
  newer.ctx.cancelGameToyRun('Toy A');

  const reconnected = runtime();
  startLongRun(reconnected);
  reconnected.setDevices([]);
  reconnected.setDevices([{ ...reconnected.raw, OSRGeneration: 2 }]);
  await wait(400);
  assert.equal(stops(reconnected), 0);
});

test('a failed stop is visible in the device status', async () => {
  const r = runtime();
  const send = r.ctx.intifaceService.sendRaw;
  r.ctx.intifaceService.sendRaw = async message => { if (message.StopDeviceCmd) throw new Error('StopDeviceCmd timed out'); return send(message); };
  startLongRun(r);
  r.toy.enabled = false;
  r.ctx.syncDevicePresence();
  await wait(400);
  const last = r.ctx.lastOutputDeviceAttempt('intiface', 'Toy A');
  assert.equal(last.mode, 'stop');
  assert.equal(last.success, false);
  assert.match(last.error, /may still be running/);
});

test('Stop All invalidates queued runs and in-flight setup lookups', async () => {
  const r = runtime();
  const token = r.ctx.beginOutputRun();
  let release;
  r.ctx.getConfiguredPlayers = async () => new Promise(resolve => { release = resolve; });
  const test = r.ctx.testSetupDevice({ provider: 'intiface', deviceId: 'Toy A' });
  r.ctx.cancelPendingOutputRuns();
  release([r.player]);
  await assert.rejects(test, /cancelled/);
  assert.throws(() => r.ctx.assertOutputRunActive(token), /cancelled/);
  assert.equal(r.sent.length, 0);
});

test('manual hardware tests reject a generation that changed after rendering', async () => {
  const r = runtime();
  const expectedGeneration = r.ctx.hardwarePreflight([r.player]).devices.find(d => d.provider === 'intiface').generation;
  r.setDevices([]); r.setDevices([{ ...r.raw, OSRGeneration: 2 }]);
  await assert.rejects(r.ctx.testSetupDevice({ provider: 'intiface', deviceId: 'Toy A', expectedGeneration }), /changed/);
  assert.equal(r.sent.length, 0);
});

test('Intiface device lists preserve healthy generations; remove/add and index reuse invalidate them', () => {
  const r = runtime();
  r.ctx.setTimeout = () => 0; // Do not start the real service in this test.
  r.ctx.WebSocket = class { static OPEN = 1; };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../server/modules/intiface-service.js'), 'utf8'), r.ctx);
  const service = r.ctx.intifaceService;
  service.ws = { readyState: 1 }; service.state = 'ready';
  service.replaceDevices([r.raw]); r.ctx.syncDevicePresence();
  const first = service.devices.get(7).OSRGeneration;
  const token = r.ctx.beginOutputRun();
  service.replaceDevices([r.raw]); r.ctx.syncDevicePresence();
  assert.equal(service.devices.get(7).OSRGeneration, first);
  assert.equal(r.ctx.presenceDeviceAllowed(r.toy, token), true);
  service.handleMessage({ data: JSON.stringify([{ DeviceRemoved: { DeviceIndex: 7 } }]) });
  service.handleMessage({ data: JSON.stringify([{ DeviceAdded: r.raw }]) });
  assert.notEqual(service.devices.get(7).OSRGeneration, first);
  assert.equal(r.ctx.presenceDeviceAllowed(r.toy, token), false);
  const second = service.devices.get(7).OSRGeneration;
  service.replaceDevices([{ ...r.raw, DeviceName: 'Different Toy' }]);
  assert.notEqual(service.devices.get(7).OSRGeneration, second);
  const beforeStop = service.devices.get(7).OSRGeneration;
  r.ctx.cancelPendingOutputRuns();
  assert.notEqual(service.devices.get(7).OSRGeneration, beforeStop, 'Stop All also invalidates delayed browser preview packets');
});

test('replacing an unfinished round stops its Toy before the new round starts', async () => {
  const r = runtime();
  const first = await r.ctx.beginGameRound();
  assert.equal(r.ctx.startGameToyRun(r.toy, { rolledValue: 30, mode: 'normal', durationMsOverride: 5000, outputRunToken: first.outputRunToken }).started, true);
  const second = await r.ctx.beginGameRound();
  assert.equal(second.replacedRound, true);
  assert.ok(r.sent.some(message => message.StopAllDevices), 'the stop was sent before the new token was returned');
  const count = r.sent.length;
  await wait(400);
  assert.equal(r.sent.slice(count).some(message => !message.StopDeviceCmd), false, 'the old pattern sends no more steps');
});

test('a sequence that already started finishes after its round, but not after Stop All', async () => {
  for (const [cancel, expected] of [[false, 2], [true, 1]]) {
    const r = runtime();
    const activated = [];
    r.ctx.activateEventPlayer = async (player, options) => { r.ctx.assertOutputRunActive(options.outputRunToken); activated.push(player.id); };
    const { outputRunToken } = await r.ctx.beginGameRound();
    const effects = [{ type: 'sequencePlayers', provider: 'toy', count: 2, delayMs: 250, allowRepeat: true }];
    await r.ctx.runEventDeviceEffects({ effects, rolledValue: 30, outputRunToken });
    r.ctx.endGameRound(outputRunToken);
    if (cancel) r.ctx.cancelPendingOutputRuns();
    await wait(500);
    assert.equal(activated.length, expected);
  }
});

test('a new round cancels and stops a sequence that is still running from the previous round', async () => {
  const r = runtime();
  const activated = [];
  r.ctx.activateEventPlayer = async (player, options) => { r.ctx.assertOutputRunActive(options.outputRunToken); activated.push(player.id); };
  const effects = [{ type: 'sequencePlayers', provider: 'toy', count: 3, delayMs: 250, allowRepeat: true }];
  const startSequence = async () => {
    const { outputRunToken } = await r.ctx.beginGameRound();
    await r.ctx.runEventDeviceEffects({ effects, rolledValue: 30, outputRunToken });
    r.ctx.endGameRound(outputRunToken);
  };

  await startSequence();
  assert.equal(activated.length, 1);
  assert.equal((await r.ctx.beginGameRound()).replacedRound, true);
  assert.ok(r.sent.some(message => message.StopAllDevices), 'Toys were stopped before the new round began');
  assert.ok(r.sent.some(message => message.shocks?.[0].type === 'Stop'), 'Shock devices were stopped as well');
  await wait(700);
  assert.equal(activated.length, 1, 'the old sequence sends nothing during the new round');
  r.ctx.cancelPendingOutputRuns();

  await startSequence();
  r.ctx.requestOpenShock = async () => { throw new Error('offline'); };
  await assert.rejects(r.ctx.beginGameRound(), /not every device confirmed the stop/);
});

test('a new round does not send a stop when the previous sequence has finished', async () => {
  const r = runtime();
  r.ctx.activateEventPlayer = async () => ({});
  const { outputRunToken } = await r.ctx.beginGameRound();
  await r.ctx.runEventDeviceEffects({ effects: [{ type: 'sequencePlayers', provider: 'toy', count: 2, delayMs: 250, allowRepeat: true }], rolledValue: 30, outputRunToken });
  r.ctx.endGameRound(outputRunToken);
  await wait(400);
  assert.equal((await r.ctx.beginGameRound()).replacedRound, false);
  assert.equal(r.sent.length, 0);
});
