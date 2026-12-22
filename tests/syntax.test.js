'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const skipped = new Set(['node_modules', '.git', 'data', 'logs', 'session-archive']);

function files(directory = root) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (skipped.has(entry.name)) return [];
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? files(file) : [file];
  });
}

test('all JavaScript, inline page scripts and example JSON files can be parsed', () => {
  let checked = 0;
  for (const file of files()) {
    const name = path.relative(root, file);
    const source = fs.readFileSync(file, 'utf8');
    const scripts = file.endsWith('.js') ? [source]
      : file.endsWith('.html') ? [...source.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]) : [];
    for (const script of scripts) {
      assert.doesNotThrow(() => new vm.Script(script, { filename: name }), name);
      checked += 1;
    }
    if (file.endsWith('.example.json')) assert.doesNotThrow(() => JSON.parse(source), name);
  }
  assert.ok(checked > 40);
});
