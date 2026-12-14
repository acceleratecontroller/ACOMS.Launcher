'use strict';

const test = require('node:test');
const assert = require('node:assert');
const R = require('../src/day-check-runner-rules');

const MIN = 60 * 1000;

test('config: only { "brain": "<absolute path>" } turns the run on', () => {
  assert.strictEqual(R.parseConfig('{"brain":"C:\\\\Dev\\\\master-brain"}', 'win32'), 'C:\\Dev\\master-brain');
  assert.strictEqual(R.parseConfig('{"brain":"/Users/d/master-brain"}', 'darwin'), '/Users/d/master-brain');
  assert.strictEqual(R.parseConfig('{"brain":"master-brain"}', 'win32'), null, 'a relative path is refused');
  assert.strictEqual(R.parseConfig('{"brain":""}', 'win32'), null);
  assert.strictEqual(R.parseConfig('{"brain":42}', 'win32'), null);
  assert.strictEqual(R.parseConfig('{}', 'win32'), null);
  assert.strictEqual(R.parseConfig('[]', 'win32'), null);
  assert.strictEqual(R.parseConfig('not json', 'win32'), null);
  assert.strictEqual(R.parseConfig('', 'win32'), null);
});

test('the command is fixed: the brain script and one argument', () => {
  assert.deepStrictEqual(R.runArgs('C:\\Dev\\master-brain', 'win32'), [
    'C:\\Dev\\master-brain\\scripts\\day-check-run.js',
    '--from-launcher'
  ]);
  assert.deepStrictEqual(R.runArgs('/Users/d/master-brain', 'darwin'), [
    '/Users/d/master-brain/scripts/day-check-run.js',
    '--from-launcher'
  ]);
});

test('start only when Controller asks, this PC is set up, and not within 30 minutes', () => {
  const now = 1_800_000_000_000;
  assert.strictEqual(R.shouldStart({ shouldRun: true, configured: true, lastStartAt: null, now }), true);
  assert.strictEqual(R.shouldStart({ shouldRun: false, configured: true, lastStartAt: null, now }), false);
  assert.strictEqual(R.shouldStart({ shouldRun: true, configured: false, lastStartAt: null, now }), false);
  assert.strictEqual(R.shouldStart({ shouldRun: 'true', configured: true, lastStartAt: null, now }), false);
  assert.strictEqual(R.shouldStart({ shouldRun: true, configured: true, lastStartAt: now - 29 * MIN, now }), false);
  assert.strictEqual(R.shouldStart({ shouldRun: true, configured: true, lastStartAt: now - 30 * MIN, now }), true);
  // A start recorded in the future (the clock moved back) does not block forever.
  assert.strictEqual(R.shouldStart({ shouldRun: true, configured: true, lastStartAt: now + 60 * MIN, now }), true);
});

test('node is found on PATH, absolute entries only', () => {
  const have = new Set(['C:\\Program Files\\nodejs\\node.exe']);
  const exists = (f) => have.has(f);
  assert.strictEqual(
    R.findNode('C:\\Windows;.\\bin;"C:\\Program Files\\nodejs"', 'win32', exists),
    'C:\\Program Files\\nodejs\\node.exe'
  );
  assert.strictEqual(R.findNode('C:\\Windows', 'win32', exists), null);
  assert.strictEqual(R.findNode('', 'win32', exists), null);
  assert.strictEqual(R.findNode(undefined, 'win32', exists), null);
  const mac = new Set(['/opt/homebrew/bin/node']);
  assert.strictEqual(R.findNode('bin:/usr/bin:/opt/homebrew/bin', 'darwin', (f) => mac.has(f)), '/opt/homebrew/bin/node');
  // A relative entry holding node is ignored.
  assert.strictEqual(R.findNode('bin', 'darwin', () => true), null);
});

test('the log is cut back to its newest part once it passes about 1 MB', () => {
  assert.strictEqual(R.logTrim(1000), null);
  assert.strictEqual(R.logTrim(R.LOG_MAX_BYTES), null);
  assert.deepStrictEqual(R.logTrim(R.LOG_MAX_BYTES + 10), { keepFrom: R.LOG_MAX_BYTES + 10 - R.LOG_KEEP_BYTES });
  assert.strictEqual(R.logTrim(NaN), null);
});
