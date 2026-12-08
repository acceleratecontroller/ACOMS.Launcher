'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { installDecision } = require('../src/update-rules');

test('an update that is ready waits for a call to end, then installs', () => {
  assert.strictEqual(installDecision({ status: 'ready', eligible: true, inCall: true }), 'wait');
  assert.strictEqual(installDecision({ status: 'ready', eligible: true, inCall: false }), 'install');
});

test('nothing to install: not downloaded, or a development build', () => {
  assert.strictEqual(installDecision({ status: 'downloading', eligible: true, inCall: false }), 'none');
  assert.strictEqual(installDecision({ status: 'ready', eligible: false, inCall: false }), 'none');
});
