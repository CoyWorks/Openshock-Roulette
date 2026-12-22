'use strict';
// Starts the real server from a temporary copy, so tests never touch the local config, database or token.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

async function startTestServer() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'osr-test-'));
  fs.cpSync(path.join(root, 'server'), path.join(directory, 'server'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'functions'));
  fs.copyFileSync(path.join(root, 'functions', 'escalation.js'), path.join(directory, 'functions', 'escalation.js'));
  fs.mkdirSync(path.join(directory, 'config'));
  for (const name of fs.readdirSync(path.join(root, 'config'))) {
    if (name.endsWith('.example.json') || name === 'intiface-templates.json') fs.copyFileSync(path.join(root, 'config', name), path.join(directory, 'config', name));
  }
  for (const name of ['server.js', 'package.json']) fs.copyFileSync(path.join(root, name), path.join(directory, name));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(directory, 'node_modules'), 'junction');

  const port = await freePort();
  const child = spawn(process.execPath, ['--no-warnings', 'server.js'], {
    cwd: directory,
    // Without a token the server refuses to contact OpenShock at all.
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', OPENSHOCK_TOKEN: '', OPENSHOCK_API_TOKEN: '', OPENSHOCK_API_HOST: '127.0.0.1', OSR_DB_PATH: path.join(directory, 'test.db') }
  });
  let output = '';
  const exited = new Promise(resolve => child.once('exit', resolve));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Test server did not start: ${output}`)), 15000);
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('running at')) { clearTimeout(timer); resolve(); } });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`Test server stopped: ${output}`)); });
  }).catch(err => { child.kill(); throw err; });

  const request = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  return {
    request,
    directory,
    async addPlayer(name, { withDevice = true } = {}) {
      const { data } = await request('/api/setup/action', { action: 'createPlayer', name });
      const player = data.players.find(item => item.name === name);
      if (withDevice) await request('/api/setup/action', { action: 'assignDevice', playerId: player.id, provider: 'openshock', deviceId: `fake-${name}` });
      return player.id;
    },
    signal(name) {
      child.kill(name);
      return exited;
    },
    async stop() {
      child.kill();
      await exited;
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

module.exports = { startTestServer };
