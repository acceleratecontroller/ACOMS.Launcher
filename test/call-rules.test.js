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

test('calls are on only when the server says so for me', () => {
  assert.strictEqual(R.callsOn({ identityId: 'me', callsEnabled: true }), true);
  assert.strictEqual(R.callsOn({ identityId: 'me', callsEnabled: false }), false);
  assert.strictEqual(R.callsOn({ identityId: 'me' }), false);
  assert.strictEqual(R.callsOn(null), false);
  const off = R.callButtons({ identityId: 'sh', name: 'Shane Smith', canCall: false, online: true, callsOff: true }, { state: 'idle' });
  assert.strictEqual(off.enabled, false);
  assert.match(off.reason, /not switched on for Shane/);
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

// ── Round 2b: quality, network words, devices ──────────────────────────────

test('poll at the set-up rate while reconnecting', () => {
  assert.strictEqual(R.pollDelayMs('active', true), 500);
  assert.strictEqual(R.pollDelayMs('active', false), 1500);
});

test('quality levels use the research bands', () => {
  assert.strictEqual(R.qualityLevel({ rttMs: 40, lossPct: 0, jitterMs: 5 }), 'good');
  assert.strictEqual(R.qualityLevel({ rttMs: 200, lossPct: 0, jitterMs: 5 }), 'fair');
  assert.strictEqual(R.qualityLevel({ rttMs: 40, lossPct: 2, jitterMs: 5 }), 'fair');
  assert.strictEqual(R.qualityLevel({ rttMs: 301, lossPct: 0, jitterMs: 5 }), 'poor');
  assert.strictEqual(R.qualityLevel({ rttMs: 40, lossPct: 3.5 }), 'poor');
  assert.strictEqual(R.qualityLevel({ jitterMs: 51 }), 'poor');
  assert.strictEqual(R.qualityLevel({}), null);
  // Over the last samples, not one bad reading.
  const s = [{ rttMs: 40 }, { rttMs: 40 }, { rttMs: 40 }, { rttMs: 40 }, { rttMs: 900 }];
  assert.strictEqual(R.recentLevel(s), 'fair');
});

test('weak-connection words say whose network it is', () => {
  assert.strictEqual(R.weakWords('poor', 'good', 'JD Test'), 'Your connection is weak');
  assert.strictEqual(R.weakWords('good', 'poor', 'JD Test'), "JD's connection is weak");
  assert.strictEqual(R.weakWords('good', 'fair', 'JD Test'), "JD's connection is a bit weak");
  assert.strictEqual(R.weakWords('good', 'good', 'JD Test'), '');
  assert.deepStrictEqual(['good', 'fair', 'poor', null].map(R.bars), [0, 2, 1, 0]);
});

test('a sample from getStats, and the end summary in the server shape', () => {
  const reports = (lost, got) => [
    { id: 'T', type: 'transport', selectedCandidatePairId: 'P' },
    { id: 'P', type: 'candidate-pair', localCandidateId: 'L', currentRoundTripTime: 0.08, availableOutgoingBitrate: 900000 },
    { id: 'L', type: 'local-candidate', candidateType: 'relay', relayProtocol: 'tcp' },
    { id: 'A', type: 'inbound-rtp', kind: 'audio', mid: '0', packetsLost: lost, packetsReceived: got, jitter: 0.012, concealedSamples: 480, totalSamplesReceived: 48000, codecId: 'C1' },
    { id: 'C1', type: 'codec', mimeType: 'audio/red' },
    { id: 'V', type: 'inbound-rtp', kind: 'video', mid: '1', freezeCount: 2, codecId: 'C2' },
    { id: 'C2', type: 'codec', mimeType: 'video/VP8' },
    { id: 'O', type: 'outbound-rtp', kind: 'video', mid: '1', qualityLimitationReason: 'bandwidth', encoderImplementation: 'libvpx' }
  ];
  const mids = { audio: '0', camera: '1', screen: '2' };
  const one = R.sampleFromStats(reports(0, 100), null, mids);
  const two = R.sampleFromStats(reports(5, 195), one, mids);
  assert.strictEqual(Math.round(two.rttMs), 80);
  assert.strictEqual(two.lossPct, 5); // 5 lost of 100 since the last sample
  assert.strictEqual(Math.round(two.jitterMs), 12);
  assert.strictEqual(two.relayProtocol, 'tcp');
  assert.strictEqual(two.audioCodec, 'red');
  assert.strictEqual(two.limitation, 'bandwidth');
  const q = R.summariseQuality([one, two]);
  assert.ok(Object.keys(q).length <= 20);
  for (const v of Object.values(q)) assert.ok(typeof v === 'number' || (typeof v === 'string' && v.length <= 40));
  assert.strictEqual(q.relayProtocol, 'tcp');
  assert.strictEqual(q.encoder, 'libvpx');
  assert.strictEqual(q.freezes, 2);
  assert.strictEqual(q.concealedPct, 1);
  assert.strictEqual(q.limitation, 'bandwidth');
  // And it rides in the end stats, cleaned.
  const end = R.endStats({ startedAt: 0, connectedAt: 10, endedAt: 2010, quality: { ...q, 'bad key': 1, long: 'x'.repeat(80) } });
  assert.strictEqual(end.quality['bad key'], undefined);
  assert.strictEqual(end.quality.long.length, 40);
});

test('my camera pauses on a starved uplink, not on one bad sample', () => {
  const starved = { limitation: 'bandwidth', outKbps: 90, rttMs: 60 };
  const fine = { limitation: 'none', outKbps: 2000, rttMs: 60 };
  assert.strictEqual(R.shouldPauseCamera([starved, starved, starved, starved, starved]), true);
  assert.strictEqual(R.shouldPauseCamera([fine, starved, starved, starved, starved]), false);
  assert.strictEqual(R.shouldPauseCamera([starved]), false);
  const poor = { rttMs: 400 };
  assert.strictEqual(R.shouldPauseCamera([poor, poor, poor, poor, poor]), true);
});

test('Bluetooth hands-free microphones and following the default', () => {
  assert.strictEqual(R.isHandsFree('Headset (WH-1000XM4 Hands-Free AG Audio)'), true);
  assert.strictEqual(R.isHandsFree('Microphone (Realtek Audio)'), false);
  const a = [{ kind: 'audioinput', deviceId: 'default', groupId: 'g1', label: 'Default - Mic' }];
  const b = [{ kind: 'audioinput', deviceId: 'default', groupId: 'g2', label: 'Default - Headset' }];
  assert.notStrictEqual(R.defaultKey(a, 'audioinput'), R.defaultKey(b, 'audioinput'));
  assert.strictEqual(R.defaultKey([], 'audioinput'), '');
});

// ── Room calls (2026-12-09) ────────────────────────────────────────────────

const member = (identityId, state, over = {}) => ({
  identityId,
  name: { me: 'Dion Hall', jd: 'James Denison', sam: 'Sam Brown', wz: 'Warrick Zed' }[identityId] || identityId,
  state,
  session: state === 'joined' ? 1 : 0,
  device: state === 'joined' ? `dev-${identityId}` : null,
  joinedAt: state === 'joined' ? '2026-12-09T01:00:00.000Z' : null,
  ...over
});
const roomCall = (members, over = {}) => ({
  id: 'rc1',
  conversationId: 'room1',
  room: true,
  video: false,
  startedBy: { identityId: 'me', name: 'Dion Hall' },
  status: 'live',
  createdAt: '2026-12-09T01:00:00.000Z',
  max: 5,
  members,
  ...over
});

test('room call: where it stands for this Launcher', () => {
  const c = roomCall([member('me', 'joined'), member('jd', 'ringing'), member('sam', 'left')]);
  assert.strictEqual(R.roomLocalState(c, 'me', 'dev-me'), 'in');
  assert.strictEqual(R.roomLocalState(c, 'me', 'dev-other'), 'elsewhere');
  assert.strictEqual(R.roomLocalState(c, 'jd', 'dev-jd'), 'ringing');
  assert.strictEqual(R.roomLocalState(c, 'sam', 'dev-sam'), 'out');
  // Added to the room after the call began: no member entry yet.
  assert.strictEqual(R.roomLocalState(c, 'wz', 'dev-wz'), 'out');
  assert.strictEqual(R.roomLocalState({ ...c, status: 'ended' }, 'me', 'dev-me'), 'ended');
  assert.strictEqual(R.roomLocalState(null, 'me', 'dev-me'), 'ended');
});

test('room call: whoever joined later makes the offer, and both sides agree', () => {
  const early = member('me', 'joined', { joinedAt: '2026-12-09T01:00:00.000Z' });
  const late = member('jd', 'joined', { joinedAt: '2026-12-09T01:00:05.000Z' });
  assert.strictEqual(R.offersTo(late, early), true);
  assert.strictEqual(R.offersTo(early, late), false);
  // The same moment: by id, still exactly one of the two.
  const a = member('aa', 'joined');
  const b = member('bb', 'joined');
  assert.strictEqual(R.offersTo(a, b), false);
  assert.strictEqual(R.offersTo(b, a), true);
});

test('room call: my connections are everyone else who is in it now', () => {
  const c = roomCall([
    member('me', 'joined', { joinedAt: '2026-12-09T01:00:03.000Z' }),
    member('jd', 'joined', { joinedAt: '2026-12-09T01:00:00.000Z' }),
    member('sam', 'joined', { joinedAt: '2026-12-09T01:00:09.000Z', session: 2 }),
    member('wz', 'ringing')
  ]);
  assert.deepStrictEqual(R.roomPeers(c, 'me'), [
    { identityId: 'jd', name: 'James Denison', session: 1, offer: true },
    { identityId: 'sam', name: 'Sam Brown', session: 2, offer: false }
  ]);
  assert.deepStrictEqual(R.roomRinging(c, 'me'), ['Warrick']);
  // Not in it myself: no connections.
  assert.deepStrictEqual(R.roomPeers(c, 'wz'), []);
});

test('room call: the ring to show is one ringing for me that I have not dealt with', () => {
  const forMe = roomCall([member('jd', 'joined'), member('me', 'ringing')], { id: 'a' });
  const declined = roomCall([member('jd', 'joined'), member('me', 'declined')], { id: 'b' });
  const mine = roomCall([member('me', 'joined'), member('jd', 'ringing')], { id: 'c' });
  assert.strictEqual(R.roomRingToShow([declined, mine, forMe], 'me', new Set()).id, 'a');
  assert.strictEqual(R.roomRingToShow([forMe], 'me', new Set(['a'])), null);
  assert.strictEqual(R.roomRingToShow(undefined, 'me', new Set()), null);
});

test('room call: the buttons in the room header', () => {
  const idle = { state: 'idle' };
  assert.deepStrictEqual(R.roomButtons('room1', null, 'me', idle), { mode: 'start', enabled: true, reason: '', count: 0 });
  const live = roomCall([member('jd', 'joined'), member('sam', 'joined'), member('me', 'missed')]);
  assert.deepStrictEqual(R.roomButtons('room1', live, 'me', idle), { mode: 'join', enabled: true, reason: '', count: 2 });
  // In it on this Launcher: the button shows the call.
  const inIt = { state: 'active', conversationId: 'room1', room: true };
  assert.strictEqual(R.roomButtons('room1', live, 'me', inIt).mode, 'show');
  // In another call: nothing can be started or joined.
  const elsewhere = { state: 'active', conversationId: 'dm1', withId: 'jd' };
  assert.strictEqual(R.roomButtons('room1', live, 'me', elsewhere).enabled, false);
  assert.strictEqual(R.roomButtons('room1', null, 'me', elsewhere).enabled, false);
  // Five in it already.
  const full = roomCall(['a', 'b', 'c', 'd', 'e'].map((id) => member(id, 'joined')));
  const b = R.roomButtons('room1', full, 'me', idle);
  assert.strictEqual(b.enabled, false);
  assert.match(b.reason, /full \(5 people\)/);
});

test('room calls need the server to say so', () => {
  assert.strictEqual(R.roomCallsOn({ callsEnabled: true, roomCalls: true }), true);
  assert.strictEqual(R.roomCallsOn({ callsEnabled: true }), false);
  assert.strictEqual(R.roomCallsOn({ roomCalls: true }), false);
  assert.strictEqual(R.roomCallsOn(null), false);
});

test('room call: its line says who was in it, and has no missed-call words for a call that ran', () => {
  const line = (call) => ({ kind: 'call', senderId: 'jd', body: 'x', payload: { call } });
  const ran = line({ id: 'rc1', video: false, outcome: 'hangup', durationS: 125, room: true, people: ['Dion Hall', 'James Denison', 'Sam Brown'] });
  assert.strictEqual(R.callLineText(ran, 'me'), 'Voice call, 2 min · Dion, James and Sam');
  assert.strictEqual(R.isMissedFor(ran, 'me'), false);
  const missed = line({ id: 'rc2', video: true, outcome: 'missed', durationS: 0, room: true, people: ['James Denison'] });
  assert.strictEqual(R.callLineText(missed, 'me'), 'Missed video call');
  assert.strictEqual(R.peopleWords(['Dion Hall']), 'Dion');
  assert.strictEqual(R.peopleWords([]), '');
});

test('signals in a room call keep who they are for', () => {
  const [batch] = R.batchSignals([
    { to: 'jd', toSession: 2, kind: 'offer', payload: { sdp: 'x' } },
    { kind: 'candidate', payload: null }
  ]);
  assert.deepStrictEqual(batch, [
    { to: 'jd', toSession: 2, kind: 'offer', payload: { sdp: 'x' } },
    { kind: 'candidate', payload: null }
  ]);
});
