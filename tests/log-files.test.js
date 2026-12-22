'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createLogWriter, isRoutineRequest } = require('../server/log-files');
const { initializeDatabase, appendLog, pruneAppLog } = require('../server/database-init');
const { startTestServer } = require('./helpers/test-server');

function writer(t, options = {}) {
  const directory = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'osr-log-')), 'logs');
  t.after(() => fs.rmSync(path.dirname(directory), { recursive: true, force: true }));
  const warnings = [];
  const log = createLogWriter({ directory, limits: () => ({ maxBytes: 200, keep: 2 }), warn: text => warnings.push(text), ...options });
  return { log, directory, warnings, read: name => fs.readFileSync(path.join(directory, name), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line).n) };
}

test('logging returns immediately and keeps the order', async t => {
  const { log, directory, read } = writer(t, { limits: () => ({ maxBytes: 100000, keep: 2 }) });
  for (let n = 0; n < 50; n += 1) log.append('a.log', { n });
  assert.equal(fs.existsSync(directory), false, 'nothing is written while the caller is still busy');
  const first = log.flush();
  log.append('a.log', { n: 50 });
  await Promise.all([first, log.flush()]);
  assert.deepEqual(read('a.log'), Array.from({ length: 51 }, (_, n) => n));
});

test('files are rotated and old ones are removed', async t => {
  const { log, directory, read } = writer(t);
  for (let n = 0; n < 12; n += 1) { log.append('a.log', { n, text: 'x'.repeat(80) }); await log.flush(); }
  assert.deepEqual(fs.readdirSync(directory).sort(), ['a.log', 'a.log.1', 'a.log.2']);
  assert.deepEqual([...read('a.log.2'), ...read('a.log.1'), ...read('a.log')], [6, 7, 8, 9, 10, 11]);
  for (const name of fs.readdirSync(directory)) assert.ok(fs.statSync(path.join(directory, name)).size <= 200);
});

test('without old files, only the current file remains', async t => {
  const { log, directory } = writer(t, { limits: () => ({ maxBytes: 200, keep: 0 }) });
  for (let n = 0; n < 6; n += 1) { log.append('a.log', { n, text: 'x'.repeat(80) }); await log.flush(); }
  assert.deepEqual(fs.readdirSync(directory), ['a.log']);
});

test('a failing disk gives one warning and never throws', async t => {
  const { log, directory, warnings } = writer(t);
  fs.writeFileSync(directory, 'a file blocks the folder');
  for (let n = 0; n < 3; n += 1) { log.append('a.log', { n }); await log.flush(); }
  log.append('a.log', { n: 3 });
  log.flushSync();
  assert.equal(warnings.length, 1);
});

test('only successful repeated requests are routine', () => {
  const request = (path, extra) => isRoutineRequest({ method: 'GET', path, statusCode: 200, ...extra });
  assert.equal(request('/api/host/state?key=[redacted]'), true);
  assert.equal(request('/api/player/abc/state'), true);
  assert.equal(request('/api/host/state', { statusCode: 403 }), false);
  assert.equal(request('/api/session', { method: 'POST' }), false);
  assert.equal(request('/api/control', { method: 'POST' }), false);
});

test('the database keeps only the newest events', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initializeDatabase(db, {});
  for (let n = 0; n < 30; n += 1) appendLog(db, 'event', String(n), null);
  pruneAppLog(db, 10);
  const titles = db.prepare('SELECT title FROM app_log ORDER BY id').all().map(row => row.title);
  assert.deepEqual(titles, Array.from({ length: 10 }, (_, n) => String(n + 20)));
});

test('the server skips polling, logs other requests and keeps the log settings when saving', async t => {
  const server = await startTestServer();
  t.after(() => server.stop());
  await server.request('/api/host/state');
  await server.request('/api/player/unknown/state');
  await server.request('/api/output-run', {});
  const { data: config } = await server.request('/api/config');
  config.debug.maxLogFileMb = 7;
  await server.request('/api/config', config);
  assert.equal((await server.request('/api/config')).data.debug.maxLogFileMb, 7);
  await new Promise(resolve => setTimeout(resolve, 600));
  const requests = fs.readFileSync(path.join(server.directory, 'logs', 'incoming-api.log'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(requests.some(item => item.path === '/api/host/state' && item.responseTimeMs < 1000), false);
  assert.ok(requests.some(item => item.path === '/api/player/unknown/state' && item.statusCode === 403), 'errors are always logged');
  assert.ok(requests.some(item => item.path === '/api/output-run'));
});
