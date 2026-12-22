'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserGame } = require('./helpers/browser-game');
const { startTestServer } = require('./helpers/test-server');

const players = ['a', 'b'].map(id => ({ id, name: id.toUpperCase(), enabled: true, devices: [{ provider: 'openshock', id: `shock-${id}`, name: id, enabled: true, online: true }] }));

test('button, keyboard and host spin cannot start a second round, even after a redraw', async () => {
  const game = await createBrowserGame({ players });
  const button = game.element('spinBtn');
  const fetch = game.context.fetch;
  game.context.fetch = async (url, options) => url === '/api/host/spinner-commands'
    ? { ok: true, json: async () => ({ commands: [{ command: 'spin' }] }) } : fetch(url, options);
  let checked = false;
  game.hooks.sleep = async () => {
    if (checked) return;
    checked = true;
    game.run('redrawAllWheels()');
    assert.equal(button.disabled, true, 'redrawing must not enable the button');
    await button.onclick();
    game.listeners.keydown({ code: 'F13', repeat: false, preventDefault() {} });
    await game.run('pollHostSpinnerCommands()');
  };
  await game.run('spinRound()');
  assert.equal(checked, true);
  assert.equal(game.controls.length, 1);
  assert.equal(game.run('roundNumber'), 2, 'only one round was counted');
  assert.equal(button.disabled, false);

  await game.run('spinRound()');
  assert.equal(game.controls.length, 2, 'a new round can start afterwards');
});

test('spinning becomes available again after an error', async () => {
  const game = await createBrowserGame({ players });
  game.hooks.control = () => { throw new Error('connection lost'); };
  await game.run('spinRound()');
  assert.equal(game.run('roundInProgress'), false);
  assert.equal(game.element('spinBtn').disabled, false);
});

test('Stop All ends the round at the next step and allows a new round', async () => {
  const game = await createBrowserGame({ players });
  let sleeps = 0;
  game.hooks.sleep = async () => { sleeps += 1; if (sleeps === 1) await game.run('stopAll()'); };
  await game.run('spinRound()');
  assert.equal(sleeps, 1, 'the cancelled round does not keep spinning');
  assert.deepEqual(game.controls, []);
  assert.equal(game.element('spinBtn').disabled, false);
});

test('the button stays disabled when nobody can play', async () => {
  const game = await createBrowserGame({ players: [players[0]] });
  await game.eliminate('a');
  assert.equal(game.element('spinBtn').disabled, true);
});

test('an unfinished round is replaced and can no longer send output', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  const id = await server.addPlayer('Alice', { withDevice: false });
  const start = async () => (await server.request('/api/output-run', {})).data;
  const hit = outputRunToken => server.request('/api/control', { id, selectedValue: 5, outputRunToken });

  const first = await start();
  assert.equal(first.replacedRound, false);
  assert.equal((await hit(first.outputRunToken)).status, 200);

  const second = await start();
  assert.equal(second.replacedRound, true);
  assert.equal((await hit(first.outputRunToken)).status, 400);
  assert.equal((await server.request('/api/event-effects/run', { effects: [], outputRunToken: first.outputRunToken })).status, 400);
  assert.equal((await hit(second.outputRunToken)).status, 200);

  await server.request('/api/output-run/end', { outputRunToken: first.outputRunToken });
  assert.equal((await hit(second.outputRunToken)).status, 200, 'an old page cannot end a newer round');
});

test('a finished or cancelled round cannot start new output, but Stop still works', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  const id = await server.addPlayer('Alice', { withDevice: false });
  for (const close of ['/api/output-run/end', '/api/stop-all']) {
    const { outputRunToken } = (await server.request('/api/output-run', {})).data;
    await server.request(close, { outputRunToken });
    const refused = await server.request('/api/control', { id, selectedValue: 5, outputRunToken });
    assert.equal(refused.status, 400, close);
    assert.match(refused.data.error, /has ended/);
    assert.equal((await server.request('/api/event-effects/run', { effects: [], outputRunToken })).status, 400, close);
    assert.equal((await server.request('/api/control', { id, mode: 'stop', outputRunToken })).status, 200, close);
    assert.equal((await server.request('/api/output-run', {})).data.replacedRound, false, 'the next round starts normally');
    await server.request('/api/stop-all', {});
  }
});

test('a new round does not start when the old output could not be stopped', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  await server.addPlayer('Alice'); // The stop for this device fails, because the server has no token.
  await server.request('/api/output-run', {});
  const refused = await server.request('/api/output-run', {});
  assert.equal(refused.status, 503);
  assert.match(refused.data.error, /not every device confirmed the stop/);
  assert.equal((await server.request('/api/output-run', {})).status, 200, 'the host can try again after checking');
});

test('every round is closed on the server, also after an error', async () => {
  const game = await createBrowserGame({ players });
  const ended = () => game.requests.filter(item => item.route === '/api/output-run/end').length;
  await game.run('spinRound()');
  assert.equal(ended(), 1);
  game.hooks.control = () => { throw new Error('connection lost'); };
  await game.run('spinRound()');
  assert.equal(ended(), 2);
  assert.equal(game.run('roundInProgress'), false);
});
