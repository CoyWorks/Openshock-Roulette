'use strict';
// Runs the real main-screen scripts in a VM with a fake page and server. No hardware or network.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const example = JSON.parse(fs.readFileSync(path.join(root, 'config', 'config.example.json'), 'utf8'));

function fakeElement(id) {
  const noop = () => {};
  const element = {
    id, value: '', textContent: '', innerHTML: '', className: '', hidden: false, disabled: false, checked: true,
    width: 100, height: 100, style: {}, dataset: {}, children: [],
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop, closest: () => null, contains: () => false,
    appendChild(child) { this.children.push(child); return child; },
    querySelectorAll: () => [], querySelector: () => null,
    getContext: () => new Proxy({}, { get: () => noop, set: () => true })
  };
  return element;
}

async function createBrowserGame({ players, session = {}, eventCards = [], config = {} }) {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const pageIds = new Set([...html.matchAll(/ id="([^"]+)"/g)].map(match => match[1]));
  const elements = new Map();
  const getElement = id => {
    if (!pageIds.has(id)) return null;
    if (!elements.has(id)) elements.set(id, fakeElement(id));
    return elements.get(id);
  };
  const controls = [];
  const requests = [];
  const listeners = {};
  const state = { setupCompleted: true, roundNumber: 1, pendingRoundModifiers: [], ...session };
  const hooks = { sleep: null, control: null };
  const runtimeConfig = {
    safety: example.safety, ui: example.ui, economy: example.economy, keyboard: example.keyboard,
    shockers: example.shockers, targetWheel: { playerWeight: 100, safeWeight: 0, shockAllWeight: 0 },
    fateWheel: [{ key: 'low', name: 'Low', min: 20, max: 20, weight: 10, enabled: true, escalates: 'neutral' }],
    game: { ...example.game, hiddenDoubleHitChancePercent: 0, escalationEnabled: false },
    eventCards: { enabled: false, chancePercent: 0, displayDurationMs: 0 },
    ...config
  };

  const fetch = async (url, options = {}) => {
    const route = String(url).split('?')[0];
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ route, body });
    let data = {};
    if (route === '/api/config') data = JSON.parse(JSON.stringify(runtimeConfig));
    else if (route === '/api/event-cards') data = { enabled: true, cards: eventCards };
    else if (route === '/api/shockers') data = { shockers: [], players: JSON.parse(JSON.stringify(players)) };
    else if (route === '/api/session') data = JSON.parse(JSON.stringify(state));
    else if (route === '/api/output-run') data = { outputRunToken: 'run' };
    else if (route === '/api/output-status') data = { providers: {}, players: players.map(player => ({ playerId: player.id, devices: player.devices.map(device => ({ ...device, canActivate: device.online !== false, mappingReady: true })) })) };
    else if (route === '/api/event-effects/run') data = await hooks.event?.(body) || { delivery: { players: [], skipped: false, failures: [] } };
    else if (route === '/api/host/spinner-commands') data = hooks.spinner?.() || { commands: [], hostPaused: state.hostPaused === true };
    else if (route === '/api/control') {
      controls.push(body.id);
      data = { sent: hooks.control?.(body) || { ok: true, appliedValue: body.selectedValue } };
    }
    return { ok: true, json: async () => data };
  };

  const context = {
    console, fetch, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      title: '', activeElement: null, getElementById: getElement, createElement: () => fakeElement('created'),
      querySelectorAll: () => [], querySelector: () => null,
      addEventListener: (type, handler) => { listeners[type] = handler; }
    }
  };
  context.window = context;
  context.location = { href: '', replace() { throw new Error('unexpected redirect to setup'); } };
  vm.createContext(context);
  // Same files and order as the page, because later scripts override earlier functions.
  for (const [, file] of html.matchAll(/<script src="([^"]+)"/g)) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  const run = code => vm.runInContext(code, context);
  context.sleep = async ms => { await hooks.sleep?.(ms); };
  context.waitForEventContinue = async () => {};
  context.loadPlayerObjectivePanel = async () => {};
  for (let i = 0; i < 100 && !run('sessionSaveEnabled'); i += 1) await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  return {
    context, run, state, hooks, controls, requests, listeners,
    element: getElement,
    eliminate: id => run(`setPlayerEliminated(getShockerById(${JSON.stringify(id)}), true, "test")`),
    log: () => getElement('log').textContent
  };
}

module.exports = { createBrowserGame };
