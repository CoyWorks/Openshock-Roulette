'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'config', 'objectives.example.json'), 'utf8'));

function server() {
  const context = {
    console, require: name => name === './database-init' ? { appendLog() {}, pruneAppLog() {}, readObjectivesFileNormalized: () => catalog } : require(name),
    CONFIG: { fateWheel: [] }, logLimits: () => ({ appLogRows: 100 }), getDatabase: () => ({}),
    clampInt: (n, min, max) => Math.max(min, Math.min(max, Math.round(Number.isFinite(Number(n)) ? Number(n) : min)))
  };
  vm.createContext(context);
  for (const file of ['database-session.js', 'objectives-roles.js', 'economy-host-state.js']) vm.runInContext(fs.readFileSync(path.join(root, 'server/modules', file), 'utf8'), context);
  context.getDatabase = () => ({});
  return context;
}

test('increasing one statistic keeps and adds up all others', () => {
  const ctx = server();
  const state = {};
  const names = ctx.PLAYER_STAT_NAMES;
  for (let i = 0; i < 3; i += 1) for (const name of names) ctx.incrementPlayerServerStat(state, 'a', name, 1);
  for (const name of names) assert.equal(state.playerStats.a[name], 3, name);
});

test('statistics survive session validation and merging', () => {
  const ctx = server();
  const stats = Object.fromEntries(ctx.PLAYER_STAT_NAMES.map((name, index) => [name, index + 2]));
  assert.deepEqual({ ...ctx.validateSessionState({ playerStats: { a: stats } }).playerStats.a }, stats);
  assert.deepEqual({ ...ctx.mergePlayerStatsForSessionSave({ a: {} }, { a: stats }).a }, stats);
});

test('high hits and event cards count for every role; bonus points stay role-specific', () => {
  for (const role of ['merchant', 'gambler', 'cultist', 'chaos-agent']) {
    const ctx = server();
    ctx.Math = Object.assign(Object.create(Math), { random: () => 0.99 }); // No random Chaos Agent bonus.
    const state = { hiddenRoles: { a: { roleId: role } } };
    for (let round = 1; round <= 3; round += 1) {
      ctx.processRolePassivesForRoundResult(state, { roundNumber: round, resultType: 'shock', eventId: 'card', targets: [{ playerId: 'a', rolledValue: 80 }] });
    }
    assert.equal(state.playerStats.a.highPlusSurvived, 3, role);
    assert.equal(state.playerStats.a.eventCardsExperienced, 3, role);
    assert.equal(state.playerPoints?.a ?? 0, { gambler: 6, cultist: 3 }[role] ?? 0, role);
  }
});

test('low shocks and vibes do not count as high hits', () => {
  const ctx = server();
  const state = {};
  ctx.processRolePassivesForRoundResult(state, { roundNumber: 1, resultType: 'shock', targets: [{ playerId: 'a', rolledValue: 20 }] });
  ctx.processRolePassivesForRoundResult(state, { roundNumber: 2, resultType: 'vibe', targets: [{ playerId: 'a', rolledValue: 0 }] });
  assert.equal(state.playerStats?.a?.highPlusSurvived ?? 0, 0);
});

test('every default objective and role goal uses a stored statistic', () => {
  const ctx = server();
  const known = new Set([...ctx.PLAYER_STAT_NAMES, 'roundsSinceSelected', 'roundsSinceShocked']);
  for (const item of catalog.objectives) assert.ok(known.has(item.type), item.id);
  for (const role of catalog.hiddenRoles.filter(item => item.triggerType)) assert.ok(known.has(role.triggerType), role.id);
});
