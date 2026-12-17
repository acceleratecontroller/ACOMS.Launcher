'use strict';

// The fake Controller's call rules, held to the contract
// (master brain: design/2026-12-04-launcher-chat-calls.md). The Launcher's
// smoke test leans on this fake, so it has to behave as the real one will.

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { CallBook, startFake } = require('./fake-controller');

function setup(timeouts) {
  let now = Date.parse('2026-12-04T01:00:00Z');
  const clock = { tick: (ms) => (now += ms) };
  const book = new CallBook({
    people: [
      { identityId: 'a', name: 'Alice Ames' },
      { identityId: 'b', name: 'Bob Brown' },
      { identityId: 'c', name: 'Cat Cole' }
    ],
    timeouts,
    now: () => now
  });
  for (const p of ['a', 'b', 'c']) book.sync(p, { calls: true, appVersion: '1.0.57' });
  return { book, clock };
}

function throws409(fn, code) {
  try {
    fn();
  } catch (err) {
    assert.strictEqual(err.status, 409);
    assert.strictEqual(err.body.code, code);
    return err.body;
  }
  assert.fail('expected a 409');
}

const callLines = (book) => book.messages.filter((m) => m.kind === 'call');

test('create, ring, answer, signal, poll, hang up', () => {
  const { book, clock } = setup();
  const { call, iceServers, relay } = book.create('a', { toIdentityId: 'b', video: true, deviceId: 'A1' });
  assert.strictEqual(call.status, 'ringing');
  assert.deepStrictEqual(iceServers, []);
  assert.strictEqual(relay, false);
  assert.strictEqual(book.sync('b', { calls: true }).calls[0].id, call.id);

  const ans = book.answer('b', call.id, { deviceId: 'B1' });
  assert.strictEqual(ans.call.status, 'active');
  assert.strictEqual(ans.call.calleeDevice, 'B1');
  assert.strictEqual(book.sync('b', { calls: true }).calls.length, 0);

  book.signal('a', call.id, { deviceId: 'A1', signals: [{ kind: 'offer', payload: { sdp: 'o' } }] });
  const p1 = book.poll('b', call.id, { deviceId: 'B1', after: 0 });
  assert.deepStrictEqual(p1.signals.map((s) => s.kind), ['offer']);
  // Never your own signals back, and nothing at or below the cursor.
  assert.deepStrictEqual(book.poll('a', call.id, { deviceId: 'A1', after: 0 }).signals, []);
  assert.deepStrictEqual(book.poll('b', call.id, { deviceId: 'B1', after: p1.cursor }).signals, []);

  for (let i = 0; i < 2; i += 1) {
    clock.tick(30 * 1000); // both heard from, so it is not lost
    book.poll('a', call.id, { deviceId: 'A1', after: 0 });
    book.poll('b', call.id, { deviceId: 'B1', after: 0 });
  }
  const end = book.end('a', call.id, { deviceId: 'A1', stats: { connected: true, route: 'direct' } });
  assert.strictEqual(end.call.endReason, 'hangup');
  // Safe to repeat, and the other side's stats are still kept.
  const again = book.end('b', call.id, { deviceId: 'B1', stats: { connected: true, route: 'direct' } });
  assert.strictEqual(again.call.endReason, 'hangup');
  assert.deepStrictEqual(Object.keys(book.calls.get(call.id).stats).sort(), ['A1', 'B1']);

  const lines = callLines(book);
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].senderId, 'a');
  assert.deepStrictEqual(lines[0].payload.call, { id: call.id, video: true, outcome: 'hangup', durationS: 60 });
});

test('first device wins; a second answer is gone', () => {
  const { book } = setup();
  const { call } = book.create('a', { toIdentityId: 'b', video: false, deviceId: 'A1' });
  book.answer('b', call.id, { deviceId: 'B1' });
  const body = throws409(() => book.answer('b', call.id, { deviceId: 'B2' }), 'gone');
  assert.strictEqual(body.call.calleeDevice, 'B1');
  // The device that lost cannot signal.
  assert.throws(() => book.signal('b', call.id, { deviceId: 'B2', signals: [{ kind: 'candidate', payload: null }] }), (e) => e.status === 403);
});

test('only the person called may answer; self and unknown people are refused', () => {
  const { book } = setup();
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  assert.throws(() => book.answer('a', call.id, { deviceId: 'A1' }), (e) => e.status === 403);
  assert.throws(() => book.create('c', { toIdentityId: 'c', deviceId: 'C1' }), (e) => e.status === 400);
  assert.throws(() => book.create('c', { toIdentityId: 'nobody', deviceId: 'C1' }), (e) => e.status === 404);
});

test('ringing ends: decline by the callee, cancel by the caller', () => {
  const { book } = setup();
  const one = book.create('a', { toIdentityId: 'b', deviceId: 'A1' }).call;
  assert.strictEqual(book.end('b', one.id, { deviceId: 'B9' }).call.endReason, 'declined');
  const two = book.create('a', { toIdentityId: 'b', deviceId: 'A1' }).call;
  assert.strictEqual(book.end('a', two.id, { deviceId: 'A1' }).call.endReason, 'cancelled');
  assert.deepStrictEqual(callLines(book).map((m) => m.payload.call.outcome), ['declined', 'cancelled']);
  assert.deepStrictEqual(callLines(book).map((m) => m.body), ['Call declined', 'Call cancelled']);
});

test('active + reason failed ends as failed', () => {
  const { book } = setup();
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  book.answer('b', call.id, { deviceId: 'B1' });
  assert.strictEqual(book.end('b', call.id, { deviceId: 'B1', reason: 'failed' }).call.endReason, 'failed');
});

test('busy: either person in a call; the person called still gets a missed call line', () => {
  const { book } = setup();
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  book.answer('b', call.id, { deviceId: 'B1' });
  throws409(() => book.create('c', { toIdentityId: 'b', deviceId: 'C1' }), 'busy');
  const line = callLines(book).find((m) => m.senderId === 'c');
  assert.ok(line, 'a missed call line for b');
  assert.strictEqual(line.payload.call.outcome, 'busy');
  const busyCall = [...book.calls.values()].find((x) => x.from.identityId === 'c');
  assert.strictEqual(busyCall.status, 'ended');
  assert.strictEqual(busyCall.endReason, 'busy');
  assert.strictEqual(line.payload.call.id, busyCall.id);
  // Only the caller in a call: busy, and no line.
  const before = callLines(book).length;
  throws409(() => book.create('a', { toIdentityId: 'c', deviceId: 'A1' }), 'busy');
  assert.strictEqual(callLines(book).length, before);
});

test('glare: they are already ringing me, so I get their call to answer', () => {
  const { book } = setup();
  const { call } = book.create('b', { toIdentityId: 'a', deviceId: 'B1' });
  const body = throws409(() => book.create('a', { toIdentityId: 'b', deviceId: 'A1' }), 'incoming');
  assert.strictEqual(body.call.id, call.id);
});

test('timeouts: missed at 45 s, cancelled when the caller goes quiet for 20 s, lost after 40 s', () => {
  const { book, clock } = setup();
  const one = book.create('a', { toIdentityId: 'b', deviceId: 'A1' }).call;
  for (let i = 0; i < 9; i += 1) {
    clock.tick(5000);
    book.poll('a', one.id, { deviceId: 'A1', after: 0 });
  }
  assert.strictEqual(book.poll('a', one.id, { deviceId: 'A1', after: 0 }).call.endReason, 'missed');

  const two = book.create('a', { toIdentityId: 'b', deviceId: 'A1' }).call;
  clock.tick(20 * 1000);
  assert.strictEqual(book.sync('b', { calls: true }).calls.length, 0);
  assert.strictEqual(book.calls.get(two.id).endReason, 'cancelled');

  const three = book.create('a', { toIdentityId: 'b', deviceId: 'A1' }).call;
  book.answer('b', three.id, { deviceId: 'B1' });
  clock.tick(39 * 1000);
  book.poll('a', three.id, { deviceId: 'A1', after: 0 }); // only one side is heard
  clock.tick(1000);
  assert.strictEqual(book.poll('a', three.id, { deviceId: 'A1', after: 0 }).call.endReason, 'lost');
});

test('signal limits: only the two devices, 409 once ended, at most 50, 64 KB each', () => {
  const { book } = setup();
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  book.answer('b', call.id, { deviceId: 'B1' });
  assert.throws(() => book.signal('c', call.id, { deviceId: 'C1', signals: [{ kind: 'candidate', payload: null }] }), (e) => e.status === 404);
  assert.throws(() => book.signal('a', call.id, { deviceId: 'A1', signals: [] }), (e) => e.status === 400 && e.body.error === 'No signals');
  const tooMany = Array.from({ length: 51 }, () => ({ kind: 'candidate', payload: {} }));
  assert.throws(() => book.signal('a', call.id, { deviceId: 'A1', signals: tooMany }), (e) => e.status === 400);
  const big = [{ kind: 'offer', payload: { sdp: 'x'.repeat(65 * 1024) } }];
  assert.throws(() => book.signal('a', call.id, { deviceId: 'A1', signals: big }), (e) => e.status === 400 && Array.isArray(e.body.issues));
  // null is accepted (end of candidates); a missing payload is not.
  book.signal('a', call.id, { deviceId: 'A1', signals: [{ kind: 'candidate', payload: null }] });
  assert.throws(() => book.signal('a', call.id, { deviceId: 'A1', signals: [{ kind: 'candidate' }] }), (e) => e.status === 400);
  book.end('a', call.id, { deviceId: 'A1' });
  throws409(() => book.signal('a', call.id, { deviceId: 'A1', signals: [{ kind: 'candidate', payload: null }] }), 'ended');
});

test('canCall follows whether the person\'s Launcher sent calls: true in the last 90 s', () => {
  const { book, clock } = setup();
  assert.strictEqual(book.sync('a', { calls: true }).people.find((p) => p.identityId === 'b').canCall, true);
  clock.tick(91 * 1000);
  book.sync('b', { appVersion: '1.0.56' });
  const b = book.sync('a', { calls: true }).people.find((p) => p.identityId === 'b');
  assert.strictEqual(b.canCall, false);
});

test('over http: the port says who is asking', async () => {
  const fake = await startFake({
    people: [
      { identityId: 'a', name: 'Alice', port: 0 },
      { identityId: 'b', name: 'Bob', port: 0 }
    ]
  });
  try {
    const post = (who, path, body) =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request(
          { host: '127.0.0.1', port: fake.ports[who], path, method: 'POST', headers: { 'Content-Type': 'application/json' } },
          (res) => {
            let text = '';
            res.on('data', (d) => (text += d));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
          }
        );
        req.on('error', reject);
        req.end(data);
      });
    assert.strictEqual((await post('a', '/api/chat/sync', { calls: true })).body.me.identityId, 'a');
    assert.strictEqual((await post('b', '/api/chat/sync', { calls: true })).body.me.identityId, 'b');
    const created = await post('a', '/api/chat/calls', { toIdentityId: 'b', video: false, deviceId: 'A1' });
    assert.strictEqual(created.status, 201);
    const busy = await post('b', '/api/chat/calls', { toIdentityId: 'a', video: false, deviceId: 'B1' });
    assert.strictEqual(busy.status, 409);
    assert.strictEqual(busy.body.code, 'incoming');
  } finally {
    await fake.close();
  }
});

test('a second call between the same two people stands down silently', () => {
  const { book } = setup();
  book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  throws409(() => book.create('a', { toIdentityId: 'b', deviceId: 'A2' }), 'busy');
  assert.strictEqual(callLines(book).length, 0);
});

test('signals only once active; the ringing callee can read the call but gets none', () => {
  const { book } = setup();
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  throws409(() => book.signal('a', call.id, { deviceId: 'A1', signals: [{ kind: 'candidate', payload: null }] }), 'ringing');
  const p = book.poll('b', call.id, { deviceId: 'B7', after: 0 });
  assert.strictEqual(p.call.status, 'ringing');
  assert.deepStrictEqual(p.signals, []);
  assert.strictEqual(p.cursor, 0);
});

test('end rules: the caller must use its own device; any callee device declines', () => {
  const { book } = setup();
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  assert.throws(() => book.end('a', call.id, { deviceId: 'A2' }), (e) => e.status === 403);
  assert.strictEqual(book.end('b', call.id, { deviceId: 'B5' }).call.endReason, 'declined');
});

test('bad bodies are 400 with issues: deviceId, after, video', () => {
  const { book } = setup();
  assert.throws(() => book.create('a', { toIdentityId: 'b', deviceId: 'has space' }), (e) => e.status === 400 && Array.isArray(e.body.issues));
  assert.throws(() => book.create('a', { toIdentityId: 'b', deviceId: 'x'.repeat(101) }), (e) => e.status === 400);
  assert.throws(() => book.create('a', { toIdentityId: 'b', deviceId: 'A1', video: 'yes' }), (e) => e.status === 400);
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' }); // video defaults to false
  assert.strictEqual(call.video, false);
  assert.throws(() => book.poll('a', call.id, { deviceId: 'A1', after: -1 }), (e) => e.status === 400);
  assert.throws(() => book.poll('a', call.id, { deviceId: 'A1', after: 1.5 }), (e) => e.status === 400);
});

test('at most 200 signals per poll; the cursor is the highest seq returned', () => {
  const { book } = setup();
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  book.answer('b', call.id, { deviceId: 'B1' });
  for (let i = 0; i < 5; i += 1) {
    const batch = Array.from({ length: 50 }, () => ({ kind: 'candidate', payload: {} }));
    book.signal('a', call.id, { deviceId: 'A1', signals: batch });
  }
  const first = book.poll('b', call.id, { deviceId: 'B1' });
  assert.strictEqual(first.signals.length, 200);
  assert.strictEqual(first.cursor, first.signals[199].seq);
  assert.strictEqual(book.poll('b', call.id, { deviceId: 'B1', after: first.cursor }).signals.length, 50);
});

test('the call line: whole seconds, long calls in hours, a lost call reads like a hangup', () => {
  const { book, clock } = setup({ activeSilentMs: 1e9 });
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  book.answer('b', call.id, { deviceId: 'B1' });
  clock.tick(65 * 60 * 1000 + 400);
  book.end('a', call.id, { deviceId: 'A1' });
  const line = callLines(book)[0];
  assert.strictEqual(line.payload.call.durationS, 3900);
  assert.strictEqual(line.body, 'Voice call, 1 h 5 min');
});

test('relay is true only when the ICE list holds a turn: or turns: address', () => {
  const plain = new CallBook({ people: [{ identityId: 'a', name: 'A' }, { identityId: 'b', name: 'B' }], iceServers: [{ urls: 'stun:stun.example:3478' }] });
  plain.sync('a', { calls: true });
  plain.sync('b', { calls: true });
  assert.strictEqual(plain.create('a', { toIdentityId: 'b', deviceId: 'A1' }).relay, false);
  const turn = new CallBook({
    people: [{ identityId: 'a', name: 'A' }, { identityId: 'b', name: 'B' }],
    iceServers: [{ urls: ['stun:x:3478', 'turns:x:443?transport=tcp'], username: 'u', credential: 'p' }]
  });
  turn.sync('a', { calls: true });
  turn.sync('b', { calls: true });
  const res = turn.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  assert.strictEqual(res.relay, true);
  assert.strictEqual(res.iceServers[0].username, 'u');
});

test('matches the real routes: 404 for someone not on the call, words, time-out moments, stats', () => {
  const { book, clock } = setup({ activeSilentMs: 40000 });
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  for (const fn of ['answer', 'end', 'poll']) {
    assert.throws(() => book[fn]('c', call.id, { deviceId: 'C1' }), (e) => e.status === 404);
  }
  // A decline from any of the callee's PCs keeps its stats; extra keys dropped.
  book.end('b', call.id, { deviceId: 'B9', stats: { connected: false, route: null, junk: 1, quality: { rttMsAvg: 40, bad: { x: 1 } } } });
  assert.deepStrictEqual(book.calls.get(call.id).stats.B9, { connected: false, route: null, quality: { rttMsAvg: 40 } });

  // Missed: ends at ring start + ring time, not when it was noticed.
  const two = book.create('a', { toIdentityId: 'b', deviceId: 'A1' }).call;
  const start = Date.parse(two.createdAt);
  for (let i = 0; i < 9; i += 1) {
    clock.tick(5000);
    book.poll('a', two.id, { deviceId: 'A1' });
  }
  clock.tick(30000);
  const missed = book.poll('a', two.id, { deviceId: 'A1' }).call;
  assert.strictEqual(missed.endReason, 'missed');
  assert.strictEqual(Date.parse(missed.endedAt), start + 45000);

  // Lost: ends when both were last heard, and the line reads like a hangup.
  const three = book.create('a', { toIdentityId: 'b', deviceId: 'A1' }).call;
  book.answer('b', three.id, { deviceId: 'B1' });
  clock.tick(30000);
  book.poll('a', three.id, { deviceId: 'A1' });
  book.poll('b', three.id, { deviceId: 'B1' });
  const heardAt = Date.parse(book.iso());
  clock.tick(60000);
  const lost = book.poll('a', three.id, { deviceId: 'A1' }).call;
  assert.strictEqual(lost.endReason, 'lost');
  assert.strictEqual(Date.parse(lost.endedAt), heardAt);
  assert.strictEqual(callLines(book).pop().body, 'Voice call, under a minute');
});

test('an exact tie between the ring running out and the caller going quiet is missed', () => {
  const { book, clock } = setup({ ringMs: 20000, callerSilentMs: 20000 });
  const { call } = book.create('a', { toIdentityId: 'b', deviceId: 'A1' });
  clock.tick(20000);
  assert.strictEqual(book.poll('b', call.id, { deviceId: 'B1' }).call.endReason, 'missed');
});

test('sync lists only people who have opened chat', () => {
  const book = new CallBook({ people: [{ identityId: 'a', name: 'A' }, { identityId: 'b', name: 'B' }] });
  assert.deepStrictEqual(book.sync('a', { calls: true }).people, []);
});

test('messages come a page at a time, back to the first', () => {
  const { book, clock } = setup();
  const conv = book.dmBetween('a', 'b');
  for (let i = 0; i < 130; i += 1) {
    book.addMessage({ conversationId: conv.id, senderId: 'a', body: String(i) });
    clock.tick(1000);
  }
  const q = (s) => new URLSearchParams(s);
  const newest = book.messagePage(conv.id, q(''));
  assert.deepStrictEqual([newest.messages.length, newest.messages[0].body, newest.hasMore], [50, '80', true]);
  const older = book.messagePage(conv.id, q(`before=${newest.messages[0].createdAt}&limit=100`));
  assert.deepStrictEqual([older.messages.length, older.messages[0].body, older.hasMore], [80, '0', false]);
});
