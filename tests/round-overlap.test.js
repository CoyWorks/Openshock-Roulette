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

test('two tabs cannot both send output: the newest round wins', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  const id = await server.addPlayer('Alice');
  const start = async () => (await server.request('/api/output-run', {})).data;
  const hit = outputRunToken => server.request('/api/control', { id, selectedValue: 5, outputRunToken });

  const first = await start();
  assert.equal(first.replacedRound, false);
  assert.equal((await hit(first.outputRunToken)).status, 200);

  const second = await start();
  assert.equal(second.replacedRound, true);
  const refused = await hit(first.outputRunToken);
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /newer round/);
  const sequence = await server.request('/api/event-effects/run', { effects: [], outputRunToken: first.outputRunToken });
  assert.equal(sequence.status, 400, 'event effects of the old round are refused as well');
  assert.equal((await hit(second.outputRunToken)).status, 200);

  await server.request('/api/output-run/end', { outputRunToken: first.outputRunToken });
  assert.equal((await start()).replacedRound, true, 'an old tab cannot end the round of a newer tab');
});

test('a finished round is not cancelled by the next one, so its event effects can finish', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  const { outputRunToken } = (await server.request('/api/output-run', {})).data;
  await server.request('/api/output-run/end', { outputRunToken });
  assert.equal((await server.request('/api/output-run', {})).data.replacedRound, false);
  assert.equal((await server.request('/api/event-effects/run', { effects: [], outputRunToken })).status, 200);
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
