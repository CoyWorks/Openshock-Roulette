'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserGame } = require('./helpers/browser-game');
const { startTestServer } = require('./helpers/test-server');

const example = require('../config/config.example.json');
const players = [{ id: 'a', name: 'A', enabled: true, devices: [{ provider: 'openshock', id: 'shock-a', name: 'a', enabled: true, online: true }] }];

async function weights({ round, game = {}, change = fate => fate }) {
  const page = await createBrowserGame({
    players, session: { roundNumber: round },
    config: { fateWheel: example.spinners.fate.map(fate => change({ ...fate })), game: { ...example.game, ...game } }
  });
  return Object.fromEntries(JSON.parse(page.run('JSON.stringify(getFateConfig(true).map(fate => [fate.key, fate.weight]))')));
}

test('escalation never brings back a fate that was switched off', async () => {
  const change = fate => fate.key === 'deathwish' ? { ...fate, enabled: false } : fate.key === 'brutal' ? { ...fate, weight: 0 } : fate;
  const result = await weights({ round: 20, change });
  assert.equal(result.deathwish, 0);
  assert.equal(result.brutal, 0);
  assert.ok(result.high > 0);
});

const sum = (values, ...keys) => keys.reduce((total, key) => total + values[key], 0);

test('default escalation follows the chosen balance', async () => {
  assert.deepEqual(await weights({ round: 0 }), { vibe: 32, warmup: 32, low: 24, medium: 16, high: 8, brutal: 3, deathwish: 1 });
  assert.deepEqual(await weights({ round: 5 }), { vibe: 17, warmup: 17, low: 24, medium: 21, high: 13, brutal: 8, deathwish: 6 });
  const final = { vibe: 4, warmup: 4, low: 24, medium: 26, high: 18, brutal: 13, deathwish: 11 };
  assert.deepEqual(await weights({ round: 10 }), final);
  assert.deepEqual(await weights({ round: 100 }), final, 'nothing changes after round 10');
});

test('Low and Medium stay more likely than Brutal and Deathwish in every round', async () => {
  for (let round = 0; round <= 30; round += 1) {
    const result = await weights({ round });
    assert.ok(sum(result, 'low', 'medium') > sum(result, 'brutal', 'deathwish'), `round ${round}`);
    assert.ok(result.vibe > 0 && result.warmup > 0, `round ${round}`);
  }
});

test('the four settings and the off switch are respected', async () => {
  const custom = await weights({ round: 4, game: { escalationPerRound: 2, escalationMax: 6, escalationDownPerRound: 5, escalationMinWeight: 15 } });
  assert.deepEqual(custom, { vibe: 15, warmup: 15, low: 24, medium: 22, high: 14, brutal: 9, deathwish: 7 });
  assert.equal((await weights({ round: 10, game: { escalationEnabled: false } })).deathwish, 1);
  const lowBase = await weights({ round: 10, change: fate => fate.key === 'vibe' ? { ...fate, weight: 2 } : fate });
  assert.equal(lowBase.vibe, 2, 'the minimum never raises a weight that the host set lower');
});

test('the server stores the settings, adds them to an older config and simulates the current round', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  const { data: config } = await server.request('/api/config');
  for (const name of ['escalationMax', 'escalationDownPerRound', 'escalationMinWeight']) delete config.game[name];
  config.game.escalationPerRound = 2;
  const { game } = (await server.request('/api/config', config)).data.config;
  assert.deepEqual([game.escalationPerRound, game.escalationMax, game.escalationDownPerRound, game.escalationMinWeight], [2, 10, 3, 4]);
  assert.equal((await server.request('/api/config', { ...config, game: { ...game, escalationMax: 9999 } })).data.config.game.escalationMax, 200);
  await server.request('/api/config', { ...config, game: { ...game, escalationPerRound: 1 } });

  const { data: session } = await server.request('/api/session');
  await server.request('/api/session', { ...session, roundNumber: 5 });
  const { fate } = (await server.request('/api/diagnostics/simulate', { rounds: 10 })).data;
  const simulated = Object.fromEntries(fate.probabilities.segments.map(item => [item.key, item.weight]));
  assert.deepEqual(simulated, await weights({ round: 5 }), 'the simulator and the game use the same odds');
});

test('changes on the main screen are saved and shown', async () => {
  const page = await createBrowserGame({ players, session: { roundNumber: 20 }, config: { fateWheel: example.spinners.fate, game: example.game } });
  assert.equal(page.element('escalationStat').textContent, 'Escalation +10');
  page.element('escalationMax').value = '5';
  await page.run('saveConfig()');
  const saved = page.requests.findLast(item => item.route === '/api/config' && item.body).body.game;
  assert.deepEqual([saved.escalationEnabled, saved.escalationPerRound, saved.escalationMax, saved.escalationDownPerRound, saved.escalationMinWeight], [true, 1, 5, 3, 4]);
});
