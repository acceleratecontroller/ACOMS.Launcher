'use strict';

const test = require('node:test');
const assert = require('node:assert');
const R = require('../src/call-rules');

const call = (over = {}) => ({
  id: 'call1',
  conversationId: 'c1',
  video: false,
  from: { identityId: 'me', name: 'Dion Hall' },
  to: { identityId: 'jd', name: 'James Denison' },
  status: 'ringing',
  endReason: null,
  callerDevice: 'devA',
  calleeDevice: null,
  createdAt: '2026-12-04T01:00:00.000Z',
  ...over
});

test('polls fast while setting up, slower once talking', () => {
  assert.strictEqual(R.pollDelayMs('outgoing-ringing'), 500);
  assert.strictEqual(R.pollDelayMs('connecting'), 500);
  assert.strictEqual(R.pollDelayMs('active'), 1500);
  assert.strictEqual(R.pollDelayMs('incoming-ringing'), 1000);
});

test('where a call stands for this Launcher', () => {
  assert.strictEqual(R.localStateFor(call(), 'me', 'devA'), 'outgoing-ringing');
  assert.strictEqual(R.localStateFor(call(), 'jd', 'devB'), 'incoming-ringing');
  const active = call({ status: 'active', calleeDevice: 'devB' });
  assert.strictEqual(R.localStateFor(active, 'me', 'devA'), 'connecting');
  assert.strictEqual(R.localStateFor(active, 'jd', 'devB'), 'connecting');
  // Answered on JD's other PC.
  assert.strictEqual(R.localStateFor(active, 'jd', 'devC'), 'elsewhere');
  assert.strictEqual(R.localStateFor(call({ status: 'ended' }), 'me', 'devA'), 'ended');
  assert.strictEqual(R.localStateFor(null, 'me', 'devA'), 'idle');
});

test('the ring to show is the oldest one for me not already dealt with', () => {
  const a = call({ id: 'a', from: { identityId: 'x', name: 'X' }, to: { identityId: 'me', name: 'Me' }, createdAt: '2026-12-04T01:00:02Z' });
  const b = call({ id: 'b', from: { identityId: 'y', name: 'Y' }, to: { identityId: 'me', name: 'Me' }, createdAt: '2026-12-04T01:00:01Z' });
  const notMine = call({ id: 'c' });
  assert.strictEqual(R.ringToShow([a, b, notMine], 'me').id, 'b');
  assert.strictEqual(R.ringToShow([a, b], 'me', new Set(['b'])).id, 'a');
  assert.strictEqual(R.ringToShow([], 'me'), null);
  assert.strictEqual(R.ringToShow(undefined, 'me'), null);
});

test('end words say what happened in plain words, from each side', () => {
  assert.strictEqual(R.endWords(call({ endReason: 'declined' }), 'me'), 'James declined the call');
  assert.strictEqual(R.endWords(call({ endReason: 'declined' }), 'jd'), 'You declined the call');
  assert.strictEqual(R.endWords(call({ endReason: 'missed' }), 'me'), 'No answer from James');
  assert.strictEqual(R.endWords(call({ endReason: 'missed' }), 'jd'), 'Missed call from Dion');
  assert.strictEqual(R.endWords(call({ endReason: 'busy' }), 'me'), 'James is on another call');
  assert.strictEqual(R.endWords(call({ endReason: 'failed' }), 'me'), 'Could not connect');
  assert.strictEqual(R.endWords(call({ endReason: 'hangup' }), 'me'), 'Call ended');
  assert.match(R.endDetail(call({ endReason: 'failed' })), /relay/);
});

test('durations, in the server words, and the clock', () => {
  assert.strictEqual(R.durationWords(42), 'under a minute');
  assert.strictEqual(R.durationWords(12 * 60 + 40), '12 min'); // floored
  assert.strictEqual(R.durationWords(2 * 3600 + 5 * 60), '2 h 5 min');
  assert.strictEqual(R.durationWords(2 * 3600), '2 h');
  assert.strictEqual(R.clock(7), '0:07');
  assert.strictEqual(R.clock(754), '12:34');
  assert.strictEqual(R.clock(3723), '1:02:03');
});

test('initials', () => {
  assert.strictEqual(R.initials('Dion Hall'), 'DH');
  assert.strictEqual(R.initials('james'), 'J');
  assert.strictEqual(R.initials('Mary Jane Smith'), 'MS');
  assert.strictEqual(R.initials(''), '?');
});

const line = (outcome, over = {}) => ({
  id: 'm1',
  kind: 'call',
  senderId: 'jd',
  body: 'fallback',
  payload: { call: { id: 'call1', video: false, outcome, durationS: 725 } },
  ...over
});

test('a missed call is one from someone else that I did not pick up', () => {
  assert.strictEqual(R.isMissedFor(line('missed'), 'me'), true);
  assert.strictEqual(R.isMissedFor(line('cancelled'), 'me'), true);
  assert.strictEqual(R.isMissedFor(line('busy'), 'me'), true);
  assert.strictEqual(R.isMissedFor(line('hangup'), 'me'), false);
  assert.strictEqual(R.isMissedFor(line('declined'), 'me'), false);
  // I rang and they missed it: not a missed call for me.
  assert.strictEqual(R.isMissedFor(line('missed', { senderId: 'me' }), 'me'), false);
  assert.strictEqual(R.isMissedFor({ kind: 'text', senderId: 'jd' }, 'me'), false);
});

test('the call line uses the server words; a call I did not pick up is missed to me', () => {
  assert.strictEqual(R.callLineText(line('hangup'), 'me'), 'Voice call, 12 min');
  assert.strictEqual(R.callLineText(line('missed'), 'me'), 'Missed voice call');
  assert.strictEqual(R.callLineText(line('missed', { senderId: 'me' }), 'me'), 'Missed voice call');
  assert.strictEqual(R.callLineText(line('cancelled', { senderId: 'me' }), 'me'), 'Call cancelled');
  assert.strictEqual(R.callLineText(line('cancelled'), 'me'), 'Missed voice call');
  assert.strictEqual(R.callLineText(line('declined'), 'me'), 'Call declined');
  assert.strictEqual(R.callLineText(line('failed'), 'me'), 'Call failed to connect');
  assert.strictEqual(R.callLineText({ ...line('hangup'), payload: { call: { video: true, outcome: 'hangup', durationS: 30 } } }, 'me'), 'Video call, under a minute');
  assert.strictEqual(
    R.callLineText({ ...line('lost'), payload: { call: { video: true, outcome: 'lost', durationS: 60 } } }, 'me'),
    'Video call, 1 min'
  );
  // An outcome this build does not know, or no payload: the server's words.
  assert.strictEqual(R.callLineText(line('something-new'), 'me'), 'fallback');
  assert.strictEqual(R.callLineText({ kind: 'call', body: 'Missed call' }, 'me'), 'Missed call');
});

test('call buttons: enabled, disabled with a reason, or bring the call forward', () => {
  const jd = { identityId: 'jd', name: 'James Denison', canCall: true };
  assert.deepStrictEqual(R.callButtons(jd, { state: 'idle' }), { enabled: true, inCallWithThem: false, reason: '' });
  // Online but no canCall: an older Launcher.
  const old = R.callButtons({ ...jd, canCall: false, online: true }, { state: 'idle' });
  assert.strictEqual(old.enabled, false);
  assert.match(old.reason, /1\.0\.57/);
  // Known to be on an older version, even offline.
  assert.strictEqual(R.callButtons({ ...jd, canCall: false, online: false, appVersion: '1.0.56' }, { state: 'idle' }).enabled, false);
  // Simply offline (canCall lapses after 90 s): can still be rung.
  assert.strictEqual(R.callButtons({ ...jd, canCall: false, online: false, appVersion: '1.0.57' }, { state: 'idle' }).enabled, true);
  assert.strictEqual(R.callButtons(jd, { state: 'active', withId: 'jd' }).inCallWithThem, true);
  assert.strictEqual(R.callButtons(jd, { state: 'active', withId: 'other' }).enabled, false);
  // A call that has ended no longer counts.
  assert.strictEqual(R.callButtons(jd, { state: 'ended', withId: 'other' }).enabled, true);
});

test('signals go in batches of 50 and an oversized one is dropped', () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ kind: 'candidate', payload: { candidate: `c${i}` } }));
  const batches = R.batchSignals(many);
  assert.deepStrictEqual(batches.map((b) => b.length), [50, 50, 20]);
  const big = { kind: 'offer', payload: { sdp: 'x'.repeat(70 * 1024) } };
  assert.deepStrictEqual(R.batchSignals([big, { kind: 'bogus' }, { kind: 'restart', payload: {} }]), [
    [{ kind: 'restart', payload: {} }]
  ]);
  // A missing payload goes as null; the limit is UTF-8 bytes, not characters.
  assert.deepStrictEqual(R.batchSignals([{ kind: 'candidate' }]), [[{ kind: 'candidate', payload: null }]]);
  const wide = { kind: 'offer', payload: { sdp: '\u00e9'.repeat(33 * 1024) } }; // 66 KB in UTF-8
  assert.deepStrictEqual(R.batchSignals([wide]), []);
});

test('route: relay when the pair in use goes through the relay', () => {
  const reports = [
    { id: 'T', type: 'transport', selectedCandidatePairId: 'P' },
    { id: 'P', type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R', state: 'succeeded' },
    { id: 'L', type: 'local-candidate', candidateType: 'host' },
    { id: 'R', type: 'remote-candidate', candidateType: 'srflx' }
  ];
  assert.strictEqual(R.routeFromStats(reports), 'direct');
  reports[2].candidateType = 'relay';
  assert.strictEqual(R.routeFromStats(reports), 'relay');
  // No transport entry: fall back to the nominated, succeeded pair.
  assert.strictEqual(R.routeFromStats([{ ...reports[1], nominated: true }, reports[2]]), 'relay');
  assert.strictEqual(R.routeFromStats([]), null);
});

test('end stats', () => {
  assert.deepStrictEqual(R.endStats({ startedAt: 1000, connectedAt: 1800, endedAt: 61800, route: 'direct', reconnects: 1 }), {
    connected: true,
    route: 'direct',
    setupMs: 800,
    durationS: 60,
    reconnects: 1
  });
  assert.deepStrictEqual(R.endStats({ startedAt: 1000, connectedAt: null, route: 'direct' }), {
    connected: false,
    route: null,
    setupMs: null,
    durationS: 0,
    reconnects: 0
  });
});

test('devices: same id, else same name, else the default', () => {
  const devices = [
    { kind: 'audioinput', deviceId: 'a1', label: 'Headset' },
    { kind: 'audioinput', deviceId: 'a2', label: 'Laptop mic' },
    { kind: 'videoinput', deviceId: 'v1', label: 'Webcam' }
  ];
  assert.deepStrictEqual(R.pickDevice(devices, 'audioinput', { id: 'a2', label: 'Laptop mic' }), { id: 'a2', fellBack: false });
  assert.deepStrictEqual(R.pickDevice(devices, 'audioinput', { id: 'gone', label: 'Headset' }), { id: 'a1', fellBack: false });
  // Unplugged: back to the default, and say so.
  assert.deepStrictEqual(R.pickDevice(devices, 'audioinput', { id: 'gone', label: 'Old headset' }), { id: '', fellBack: true });
  assert.deepStrictEqual(R.pickDevice(devices, 'videoinput', null), { id: '', fellBack: false });
});
