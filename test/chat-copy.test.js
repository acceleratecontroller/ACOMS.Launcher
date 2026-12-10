'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { MAX_CHARS, selectionText, messageText } = require('../src/chat-copy');

test('highlighted text is copied as it is', () => {
  assert.strictEqual(selectionText('pit 4 to pit 7'), 'pit 4 to pit 7');
  assert.strictEqual(selectionText(' A1174 \n'), ' A1174 \n');
});

test('nothing highlighted, or only spaces, copies nothing', () => {
  assert.strictEqual(selectionText(''), '');
  assert.strictEqual(selectionText('  \n '), '');
  assert.strictEqual(selectionText(null), '');
  assert.strictEqual(selectionText(undefined), '');
});

test('a huge selection is cut to the limit', () => {
  assert.strictEqual(selectionText('x'.repeat(MAX_CHARS + 50)).length, MAX_CHARS);
});

test('a double-clicked message copies its words', () => {
  assert.strictEqual(messageText({ kind: 'text', body: 'Bore log is in the folder\nA1174' }), 'Bore log is in the folder\nA1174');
  assert.strictEqual(messageText({ kind: 'question', body: ' When is the pour? ' }), 'When is the pour?');
  assert.strictEqual(messageText({ kind: 'task', body: 'Send the SWMS' }), 'Send the SWMS');
});

test('a deleted message, a call line or a files-only message copies nothing', () => {
  assert.strictEqual(messageText({ kind: 'text', body: 'gone', deletedAt: '2026-12-10T01:00:00Z' }), '');
  assert.strictEqual(messageText({ kind: 'call', body: 'Call' }), '');
  assert.strictEqual(messageText({ kind: 'text', body: '' }), '');
  assert.strictEqual(messageText({ kind: 'text' }), '');
  assert.strictEqual(messageText(null), '');
});
