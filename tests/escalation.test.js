'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserGame } = require('./helpers/browser-game');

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
