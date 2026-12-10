'use strict';

const test = require('node:test');
const assert = require('node:assert');
const A = require('../src/attention-rules');
const { decideMessageToasts } = require('../src/chat-rules');

const msg = (over = {}) => ({
  id: 'm1',
  conversationId: 'c1',
  senderId: 'p-jd',
  senderName: 'JD',
  kind: 'attention',
  body: A.BODY,
  createdAt: '2026-12-10T05:02:00.000Z',
  ...over
});

test('an attention message throws an alert, not an ordinary card', () => {
  const d = decideMessageToasts({ incoming: [msg()], meId: 'p-dion' });
  assert.deepStrictEqual(d.toast, []);
  assert.strictEqual(d.attention.length, 1);
  assert.strictEqual(d.attention[0].senderName, 'JD');
  assert.deepStrictEqual(d.handled, ['m1']);
});

test('it alerts once: a message already handled does not alert again', () => {
  const d = decideMessageToasts({ incoming: [msg()], meId: 'p-dion', handledIds: new Set(['m1']) });
  assert.deepStrictEqual(d.attention, []);
});

test('my own press, seen on another computer of mine, does not alert me', () => {
  const d = decideMessageToasts({ incoming: [msg({ senderId: 'p-dion' })], meId: 'p-dion' });
  assert.deepStrictEqual(d.attention, []);
  assert.deepStrictEqual(d.toast, []);
});

test('it alerts even with the chat window in front, unless that conversation is the one on screen', () => {
  const elsewhere = decideMessageToasts({ incoming: [msg()], meId: 'p-dion', windowFocused: true, activeConversationId: 'c9' });
  assert.strictEqual(elsewhere.attention.length, 1);
  const here = decideMessageToasts({ incoming: [msg()], meId: 'p-dion', windowFocused: true, activeConversationId: 'c1' });
  assert.deepStrictEqual(here.attention, []);
  const behind = decideMessageToasts({ incoming: [msg()], meId: 'p-dion', windowFocused: false, activeConversationId: 'c1' });
  assert.strictEqual(behind.attention.length, 1);
});

test('two presses from one person in a batch make one alert; two people make two', () => {
  const d = decideMessageToasts({
    incoming: [msg(), msg({ id: 'm2' }), msg({ id: 'm3', senderId: 'p-w', senderName: 'Warrick', conversationId: 'c2' })],
    meId: 'p-dion'
  });
  assert.deepStrictEqual(
    d.attention.map((m) => m.id),
    ['m2', 'm3']
  );
});

test('an ordinary message beside it still gets its ordinary card', () => {
  const d = decideMessageToasts({ incoming: [msg(), msg({ id: 'm2', kind: 'text', body: 'ring me' })], meId: 'p-dion' });
  assert.deepStrictEqual(
    d.toast.map((m) => m.id),
    ['m2']
  );
  assert.strictEqual(d.attention.length, 1);
});

test('the line in the thread says who asked whom', () => {
  assert.strictEqual(A.lineText(msg(), 'p-dion', 'JD'), 'JD wants your attention');
  assert.strictEqual(A.lineText(msg({ senderId: 'p-dion' }), 'p-dion', 'JD'), "You asked for JD's attention");
  assert.strictEqual(A.lineText(msg({ senderId: 'p-dion' }), 'p-dion', 'James'), "You asked for James' attention");
  assert.strictEqual(A.lineText(msg({ senderId: 'p-dion' }), 'p-dion', ''), 'You asked for their attention');
});

test('the button sits out 30 seconds after a press', () => {
  assert.strictEqual(A.waitMs(undefined, 1000), 0);
  assert.strictEqual(A.waitMs(100000, 110000), 20000);
  assert.strictEqual(A.waitMs(100000, 100000 + A.COOLDOWN_MS), 0);
  assert.strictEqual(A.waitMs(100000, 999999), 0);
});

test('a short name goes up whole, a long one as the first name', () => {
  assert.strictEqual(A.bigName('JD'), 'JD');
  assert.strictEqual(A.bigName('Dion H'), 'Dion H');
  assert.strictEqual(A.bigName('Hayley Gosper'), 'Hayley');
  assert.strictEqual(A.bigName('  Warrick   Smith '), 'Warrick');
  assert.strictEqual(A.bigName(''), 'Someone');
  assert.strictEqual(A.nameSize('JD'), 'l');
  assert.strictEqual(A.nameSize('Warrick'), 'm');
  assert.strictEqual(A.nameSize('Christopher'), 's');
});

test('the alert sits in the middle of the screen; a second one steps down and right', () => {
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  const first = A.alertBounds(area, 0);
  assert.deepStrictEqual(first, { width: A.ALERT_WIDTH, height: A.ALERT_HEIGHT, x: 580, y: 300 });
  const second = A.alertBounds(area, 1);
  assert.ok(second.x > first.x && second.y > first.y);
  // A second monitor to the left, and a screen smaller than the alert.
  assert.strictEqual(A.alertBounds({ x: -1920, y: 0, width: 1920, height: 1040 }, 0).x, -1340);
  const small = A.alertBounds({ x: 0, y: 0, width: 700, height: 400 }, 3);
  assert.ok(small.x <= 0 && small.y <= 0);
});

test('it comes up from the bottom edge of the screen and ends in its place', () => {
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  const end = A.alertBounds(area, 0);
  assert.strictEqual(A.riseBounds(area, end, 0).y, 1040);
  assert.deepStrictEqual(A.riseBounds(area, end, 1), end);
  assert.deepStrictEqual(A.riseBounds(area, end, 5), end);
  // It overshoots a little on the way, then settles.
  assert.ok(A.riseBounds(area, end, 0.6).y < end.y);
  assert.strictEqual(A.riseBounds(area, end, 0.5).x, end.x);
});
