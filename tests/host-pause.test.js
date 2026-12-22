'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserGame } = require('./helpers/browser-game');
const { startTestServer } = require('./helpers/test-server');

const players = [{ id: 'a', name: 'A', enabled: true, devices: [{ provider: 'openshock', id: 'shock-a', name: 'a', enabled: true, online: true }] }];
const poll = async (game, answer) => { game.hooks.spinner = () => answer; await game.run('pollHostSpinnerCommands()'); };

test('a reloaded main screen stays paused until the host resumes', async () => {
  const game = await createBrowserGame({ players, session: { hostPaused: true } });
  assert.equal(game.element('mainResult').textContent, 'Paused by host');
  await game.run('spinRound()');
  assert.deepEqual(game.controls, []);
  await poll(game, { commands: [{ command: 'resume' }], hostPaused: false });
  await game.run('spinRound()');
  assert.deepEqual(game.controls, ['a']);
});

test('the main screen follows the stored pause, even when it missed the command', async () => {
  const game = await createBrowserGame({ players });
  await poll(game, { commands: [], hostPaused: true });
  assert.equal(game.run('hostSpinPaused'), true);
  await poll(game, { commands: [{ command: 'spin' }], hostPaused: true });
  assert.deepEqual(game.controls, [], 'a pause after a spin command wins');
});

test('a pause does not stop or hide a running round', async () => {
  const game = await createBrowserGame({ players });
  let checked = false;
  game.hooks.sleep = async () => {
    if (checked) return;
    checked = true;
    await poll(game, { commands: [{ command: 'pause' }], hostPaused: true });
    assert.notEqual(game.element('mainResult').textContent, 'Paused by host');
  };
  await game.run('spinRound()');
  assert.deepEqual(game.controls, ['a']);
  await game.run('spinRound()');
  assert.deepEqual(game.controls, ['a'], 'the next round is blocked');
});

test('the server reports the pause and clears it on a game reset', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  const paused = async () => (await server.request('/api/host/spinner-commands')).data.hostPaused;
  assert.equal(await paused(), false);
  await server.request('/api/host/spinner', { command: 'pause' });
  assert.equal(await paused(), true);
  assert.equal(await paused(), true, 'reading the commands does not clear the pause');
  await server.request('/api/session/reset', {});
  assert.equal(await paused(), false);
});
