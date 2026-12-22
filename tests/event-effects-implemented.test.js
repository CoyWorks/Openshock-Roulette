'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createBrowserGame } = require('./helpers/browser-game');

const root = path.join(__dirname, '..');
const cards = JSON.parse(fs.readFileSync(path.join(root, 'config', 'event-cards.example.json'), 'utf8')).cards;
const players = ['a', 'b', 'c'].map(id => ({ id, name: id.toUpperCase(), enabled: true, devices: [{ provider: 'openshock', id: `shock-${id}`, name: id, enabled: true, online: true }] }));

test('Mutual Destruction gives the chosen player the same result, including double hits', async () => {
  const game = await createBrowserGame({
    players, eventCards: [cards.find(card => card.id === 'mutual-destruction')],
    config: { eventCards: { enabled: true, chancePercent: 100, displayDurationMs: 0 }, game: { hiddenDoubleHitChancePercent: 100, escalationEnabled: false } },
    session: { eliminatedIds: ['c'], pendingRoundModifiers: [{ id: 'pick', type: 'guaranteedPickNextRound', targetPlayerId: 'a' }] }
  });
  let offered;
  game.context.choiceButtons = (options, onPick) => { offered = options.map(option => option.label); onPick(options[0]); };
  await game.run('spinRound()');
  assert.deepEqual(offered, ['B'], 'the target and eliminated players cannot be chosen');
  assert.deepEqual(game.controls, ['a', 'b', 'a', 'b']);
  assert.equal(game.run('playerStats.a.totalIntensity'), game.run('playerStats.b.totalIntensity'));
});

test('every known event effect is really implemented', async () => {
  const game = await createBrowserGame({ players });
  // cardAffects() also lists effect names, so only look at the code that applies them.
  const source = game.run('[resolveInteractiveEvent, applyEventEffects, resolvePostTargetEffects].map(String).join("\\n")');
  const deviceEffects = new Set(game.run('[...DEVICE_AWARE_EVENT_EFFECT_TYPES].join()').split(','));
  const context = { validateDiagnosticEventCards: null, validateDiagnosticObjectives: null, console };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, 'server/modules/diagnostics-validator-types.js'), 'utf8'), context);
  const known = context.DIAGNOSTIC_KNOWN_EVENT_EFFECT_TYPES;
  for (const type of [...known, ...cards.flatMap(card => card.effects.map(effect => effect.type))]) {
    assert.ok(deviceEffects.has(type) || source.includes(`"${type}"`), `${type} has no implementation`);
    assert.ok(known.includes(type), `${type} is missing in diagnostics`);
  }
});
