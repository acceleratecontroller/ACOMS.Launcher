'use strict';

// ---------------------------------------------------------------------------
// A fake ACOMS.Controller, for developing and proving calls on one PC
// ---------------------------------------------------------------------------
// In memory, no database, no sign-in. It answers enough of /api/chat/sync for
// the chat window to work (me, people, one conversation, its messages) and
// every /api/chat/calls* route exactly as the contract in the master brain
// says (design/2026-12-04-launcher-chat-calls.md): the ringing, busy and
// glare answers, first-device-wins, the 45 / 20 / 40 second timeouts applied
// whenever anyone reads a call, and the "call" message written when a call
// ends.
//
// WHO is asking is told by the PORT the request came in on: one port per
// person, shared state. So each Launcher is simply pointed at its own port
// (ACOMS_LAUNCHER_PORTALS, honoured only when not packaged).
//
//   node test/fake-controller.js            two people on 47801 and 47802
//
// The CallBook class holds all the rules and is unit-tested on its own
// (test/fake-controller.test.js); the http part is a thin wrapper.

const http = require('http');
const crypto = require('crypto');

const DEFAULT_TIMEOUTS = { ringMs: 45 * 1000, callerSilentMs: 20 * 1000, activeSilentMs: 40 * 1000 };
const ONLINE_MS = 90 * 1000;
const CAN_CALL_MS = 90 * 1000;
const POLL_MAX = 200;
const DEVICE_RE = /^[A-Za-z0-9_-]{1,100}$/;

function bad(error, path) {
  throw new HttpError(400, { error, issues: [{ path, message: error }] });
}

// End stats: only the documented keys, each of its documented type, plus
// `quality` (at most 20 entries, plain keys, a finite number or a string of
// at most 40 characters); anything else dropped silently. Null if nothing.
function cleanStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.connected === 'boolean') out.connected = raw.connected;
  if (raw.route === 'direct' || raw.route === 'relay' || raw.route === null) out.route = raw.route;
  for (const k of ['setupMs', 'durationS', 'reconnects']) {
    const v = raw[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.min(Math.round(v), 1e9);
  }
  if (raw.quality && typeof raw.quality === 'object' && !Array.isArray(raw.quality)) {
    const q = {};
    let n = 0;
    for (const [k, v] of Object.entries(raw.quality)) {
      if (n >= 20) break;
      if (!/^[A-Za-z0-9_]{1,40}$/.test(k)) continue;
      if ((typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 40)) {
        q[k] = v;
        n += 1;
      }
    }
    if (n > 0) out.quality = q;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function checkDevice(deviceId) {
  if (typeof deviceId !== 'string' || !DEVICE_RE.test(deviceId)) bad('deviceId must be 1-100 letters, digits, _ or -', 'deviceId');
}

// The call line's words, as Controller writes them: "under a minute",
// "12 min" (floored), "1 h 5 min", "2 h".
function durationWords(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s < 60) return 'under a minute';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

class HttpError extends Error {
  constructor(status, body) {
    super(body && body.error ? body.error : `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

function id(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

class CallBook {
  constructor({ people, timeouts = {}, iceServers = [], now = () => Date.now() } = {}) {
    this.now = now;
    // What create / answer hand out: empty by default (one PC needs none); the
    // smoke test's relay scenarios put a local TURN server here.
    this.iceServers = iceServers;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
    this.people = (people || []).map((p) => ({ ...p, lastSyncAt: 0, lastCallsAt: 0, appVersion: null }));
    this.conversations = [];
    this.messages = [];
    this.calls = new Map();
    this.seq = 0;
    this.msgSeq = 0;
    // deviceId -> last heard (ms), per call: call.heard[deviceId]
  }

  person(identityId) {
    return this.people.find((p) => p.identityId === identityId) || null;
  }

  iso(ms = this.now()) {
    return new Date(ms).toISOString();
  }

  // ── Conversations and messages ───────────────────────────────────────────

  dmBetween(a, b, create = true) {
    let c = this.conversations.find(
      (x) => x.kind === 'dm' && x.members.includes(a) && x.members.includes(b)
    );
    if (!c && create) {
      c = { id: id('conv'), kind: 'dm', members: [a, b], readAt: {}, createdAt: this.iso() };
      this.conversations.push(c);
    }
    return c || null;
  }

  addMessage({ conversationId, senderId, body, kind = 'text', payload = null }) {
    const sender = this.person(senderId);
    const m = {
      id: id('msg'),
      seq: (this.msgSeq += 1),
      conversationId,
      senderId,
      senderName: sender ? sender.name : 'Someone',
      body: String(body || ''),
      kind,
      payload,
      createdAt: this.iso(),
      editedAt: null,
      deletedAt: null
    };
    this.messages.push(m);
    return m;
  }

  publicMessage(m) {
    const { seq, ...rest } = m;
    return rest;
  }

  messagesIn(conversationId) {
    return this.messages.filter((m) => m.conversationId === conversationId).map((m) => this.publicMessage(m));
  }

  // The real route's three shapes: the newest page, the page `before` a moment,
  // and everything `from` one (with a little before it), capped.
  messagePage(conversationId, query) {
    const all = this.messagesIn(conversationId);
    const from = query && query.get('from');
    if (from) {
      const context = all.filter((m) => m.createdAt < from).slice(-10);
      const rest = all.filter((m) => m.createdAt >= from).slice(0, 500);
      return { messages: [...context, ...rest], hasMore: context.length === 10 };
    }
    const before = query && query.get('before');
    const limit = Math.min(Number.parseInt((query && query.get('limit')) || '', 10) || 50, 100);
    const page = (before ? all.filter((m) => m.createdAt < before) : all).slice(-limit);
    return { messages: page, hasMore: page.length === limit };
  }

  conversationFor(meId, c) {
    const otherId = c.members.find((x) => x !== meId);
    const other = this.person(otherId);
    const msgs = this.messages.filter((m) => m.conversationId === c.id);
    const last = msgs[msgs.length - 1] || null;
    const readAt = c.readAt[meId] || '';
    return {
      id: c.id,
      kind: 'dm',
      with: [{ identityId: otherId, name: other ? other.name : 'Someone', typing: false }],
      lastMessage: last ? this.publicMessage(last) : null,
      lastMessageAt: last ? last.createdAt : c.createdAt,
      unread: msgs.filter((m) => m.senderId !== meId && m.createdAt > readAt).length,
      otherReadAt: c.readAt[otherId] || null
    };
  }

  // ── Sync ─────────────────────────────────────────────────────────────────

  sync(meId, body = {}) {
    const me = this.person(meId);
    if (!me) throw new HttpError(401, { error: 'Not signed in' });
    me.lastSyncAt = this.now();
    if (body.calls === true) me.lastCallsAt = this.now();
    if (typeof body.appVersion === 'string') me.appVersion = body.appVersion;

    const since = typeof body.since === 'string' ? Number(body.since) || 0 : null;
    const mine = this.conversations.filter((c) => c.members.includes(meId));
    const ids = new Set(mine.map((c) => c.id));
    const incoming =
      since === null
        ? []
        : this.messages
            .filter((m) => ids.has(m.conversationId) && m.seq > since && m.senderId !== meId)
            .map((m) => this.publicMessage(m));

    this.sweep();
    const out = {
      me: { identityId: me.identityId, name: me.name, canManageRooms: false, callsEnabled: !process.env.FAKE_CALLS_OFF },
      // Only people who have opened chat.
      people: this.people
        .filter((p) => p.identityId !== meId && p.lastSyncAt)
        .map((p) => ({
          identityId: p.identityId,
          name: p.name,
          online: this.now() - p.lastSyncAt < ONLINE_MS,
          idleSince: null,
          appVersion: p.appVersion,
          // On every entry: their Launcher sent calls: true in the last 90 s.
          canCall: Boolean(p.lastCallsAt) && this.now() - p.lastCallsAt < CAN_CALL_MS
        })),
      conversations: mine.map((c) => this.conversationFor(meId, c)),
      incoming,
      changed: [],
      openQuestions: [],
      cursor: String(this.msgSeq)
    };
    // Only when the Launcher asked for it.
    if (body.calls === true) {
      out.calls = [...this.calls.values()]
        .filter((c) => c.status === 'ringing' && c.to.identityId === meId)
        .map((c) => this.publicCall(c));
    }
    return out;
  }

  // ── Calls ────────────────────────────────────────────────────────────────

  publicCall(c) {
    return {
      id: c.id,
      conversationId: c.conversationId,
      video: c.video,
      from: { ...c.from },
      to: { ...c.to },
      status: c.status,
      endReason: c.endReason,
      callerDevice: c.callerDevice,
      calleeDevice: c.calleeDevice,
      createdAt: c.createdAt,
      answeredAt: c.answeredAt,
      endedAt: c.endedAt
    };
  }

  answerBody(c) {
    // No TURN key on the fake, and a test on one PC needs no lookup server:
    // the list is empty, so relay is false (true only with a turn:/turns:
    // address in the list).
    const iceServers = this.iceServers;
    const relay = iceServers.some((s) => [].concat(s.urls || []).some((u) => /^turns?:/.test(u)));
    return { call: this.publicCall(c), iceServers, relay };
  }

  // The timeouts, applied whenever anyone reads a call, so no timer is needed.
  // Ringing: whichever comes first of the caller silent 20 s (cancelled) and
  // 45 s of ringing (missed).
  sweep() {
    const now = this.now();
    for (const c of this.calls.values()) {
      if (c.status === 'ringing') {
        const callerHeard = c.heard[c.callerDevice] || c.createdMs;
        const cancelAt = callerHeard + this.timeouts.callerSilentMs;
        const missAt = c.createdMs + this.timeouts.ringMs;
        // An exact tie is missed. The end is the moment it ran out: the ring's
        // end for missed, the caller's last word for cancelled.
        if (now >= Math.min(cancelAt, missAt)) {
          if (cancelAt < missAt) this.finish(c, 'cancelled', callerHeard);
          else this.finish(c, 'missed', missAt);
        }
      } else if (c.status === 'active') {
        const a = c.heard[c.callerDevice] || c.answeredMs;
        const b = c.heard[c.calleeDevice] || c.answeredMs;
        const lastBoth = Math.min(a, b);
        // Lost at the last moment both were heard from.
        if (now - lastBoth >= this.timeouts.activeSilentMs) this.finish(c, 'lost', Math.max(lastBoth, c.answeredMs));
      }
    }
  }

  inCall(identityId) {
    for (const c of this.calls.values()) {
      if (c.status === 'ended') continue;
      if (c.from.identityId === identityId || c.to.identityId === identityId) return c;
    }
    return null;
  }

  callBody(c) {
    const Kind = c.video ? 'Video call' : 'Voice call';
    switch (c.endReason) {
      case 'hangup':
      case 'lost': // a lost call reads like a hangup
        return `${Kind}, ${durationWords(c.durationS)}`;
      case 'declined':
        return 'Call declined';
      case 'cancelled':
        return 'Call cancelled';
      case 'failed':
        return 'Call failed to connect';
      default: // missed, busy
        return `Missed ${c.video ? 'video' : 'voice'} call`;
    }
  }

  // at: when it ended (a time-out ends at the moment it ran out, not when it
  // was noticed).
  finish(c, reason, at = this.now()) {
    if (c.status === 'ended') return;
    const now = at;
    c.status = 'ended';
    c.endReason = reason;
    c.endedAt = this.iso(now);
    // Whole seconds from answer to end; 0 if never answered.
    c.durationS = c.answeredMs ? Math.max(0, Math.round((now - c.answeredMs) / 1000)) : 0;
    const m = this.addMessage({
      conversationId: c.conversationId,
      senderId: c.from.identityId,
      kind: 'call',
      body: this.callBody(c),
      payload: { call: { id: c.id, video: c.video, outcome: reason, durationS: c.durationS } }
    });
    c.messageId = m.id;
  }

  getCall(callId) {
    this.sweep();
    const c = this.calls.get(callId);
    if (!c) throw new HttpError(404, { error: 'No such call' });
    return c;
  }

  partyOf(c, meId) {
    if (c.from.identityId === meId) return 'caller';
    if (c.to.identityId === meId) return 'callee';
    return null;
  }

  // The device recorded for my side (the callee has none until they answer).
  recordedDevice(c, party) {
    return party === 'caller' ? c.callerDevice : party === 'callee' ? c.calleeDevice : null;
  }

  newCall(me, to, conv, deviceId, video) {
    const now = this.now();
    return {
      id: id('call'),
      conversationId: conv.id,
      video: Boolean(video),
      from: { identityId: me.identityId, name: me.name },
      to: { identityId: to.identityId, name: to.name },
      status: 'ringing',
      endReason: null,
      callerDevice: deviceId,
      calleeDevice: null,
      createdAt: this.iso(now),
      answeredAt: null,
      endedAt: null,
      createdMs: now,
      answeredMs: null,
      heard: { [deviceId]: now },
      signals: [],
      stats: {}
    };
  }

  create(meId, body = {}) {
    this.sweep();
    const me = this.person(meId);
    const toId = body.toIdentityId;
    const deviceId = body.deviceId;
    if (typeof toId !== 'string' || !toId) bad('toIdentityId is required', 'toIdentityId');
    checkDevice(deviceId);
    if (body.video !== undefined && typeof body.video !== 'boolean') bad('video must be true or false', 'video');
    const video = body.video === true; // optional, default false
    if (toId === meId) throw new HttpError(400, { error: 'You cannot call yourself' });
    const to = this.person(toId);
    if (!to || !to.lastSyncAt) throw new HttpError(404, { error: 'No such person on chat' });
    const conv = this.dmBetween(meId, toId);

    // Two calls between the same two people: the later stands down silently.
    // Theirs ringing me: answer that one instead. Anything else: busy, no line.
    const between = [...this.calls.values()].find(
      (c) =>
        c.status !== 'ended' &&
        ((c.from.identityId === meId && c.to.identityId === toId) || (c.from.identityId === toId && c.to.identityId === meId))
    );
    if (between) {
      if (between.status === 'ringing' && between.from.identityId === toId) {
        throw new HttpError(409, { code: 'incoming', call: this.publicCall(between) });
      }
      throw new HttpError(409, { code: 'busy' });
    }
    // The person called is in a call: a "Missed call" line and an ended call
    // with endReason busy. Only the caller in a call: busy, no line.
    if (this.inCall(toId)) {
      const c = this.newCall(me, to, conv, deviceId, video);
      this.calls.set(c.id, c);
      this.finish(c, 'busy');
      throw new HttpError(409, { code: 'busy' });
    }
    if (this.inCall(meId)) throw new HttpError(409, { code: 'busy' });

    const c = this.newCall(me, to, conv, deviceId, video);
    this.calls.set(c.id, c);
    return this.answerBody(c);
  }

  answer(meId, callId, body = {}) {
    checkDevice(body.deviceId);
    const c = this.getCall(callId);
    const party = this.partyOf(c, meId);
    if (!party) throw new HttpError(404, { error: 'No such call' });
    if (party !== 'callee') throw new HttpError(403, { error: 'Only the person called can answer' });
    if (c.status !== 'ringing') throw new HttpError(409, { code: 'gone', call: this.publicCall(c) });
    const now = this.now();
    c.status = 'active';
    c.calleeDevice = body.deviceId; // first device wins
    c.answeredAt = this.iso(now);
    c.answeredMs = now;
    c.heard[body.deviceId] = now;
    return this.answerBody(c);
  }

  end(meId, callId, body = {}) {
    const deviceId = body.deviceId;
    checkDevice(deviceId);
    // Any word up to 40 characters; anything but "failed" is a hangup.
    if (body.reason !== undefined && body.reason !== null && (typeof body.reason !== 'string' || body.reason.length > 40)) {
      bad('reason must be up to 40 characters', 'reason');
    }
    const c = this.getCall(callId);
    const party = this.partyOf(c, meId);
    if (!party) throw new HttpError(404, { error: 'No such call' });
    const recorded = this.recordedDevice(c, party);
    const stats = cleanStats(body.stats);
    if (c.status === 'ringing') {
      // Any of the callee's devices may decline (its stats are kept); the
      // caller must use its own.
      if (party === 'caller' && deviceId !== recorded) throw new HttpError(403, { error: 'Not the device that placed the call' });
      if (stats && (party === 'callee' || deviceId === recorded)) c.stats[deviceId] = stats;
      this.finish(c, party === 'callee' ? 'declined' : 'cancelled');
    } else if (c.status === 'active') {
      if (deviceId !== recorded) throw new HttpError(403, { error: 'This device is not on the call' });
      if (stats) c.stats[deviceId] = stats;
      this.finish(c, body.reason === 'failed' ? 'failed' : 'hangup');
    } else if (stats && deviceId === recorded) {
      // A repeat after the end: 200, and the stats kept from that side's device.
      c.stats[deviceId] = stats;
    }
    return { call: this.publicCall(c) };
  }

  signal(meId, callId, body = {}) {
    const deviceId = body.deviceId;
    checkDevice(deviceId);
    if (!Array.isArray(body.signals)) bad('signals must be a list', 'signals');
    const list = body.signals;
    if (list.length === 0) bad('No signals', 'signals');
    if (list.length > 50) bad('At most 50 signals', 'signals');
    for (const s of list) {
      if (!s || !['offer', 'answer', 'candidate', 'restart'].includes(s.kind)) bad('Bad signal kind', 'signals.kind');
      if (!('payload' in s)) bad('payload is required (null is allowed)', 'signals.payload');
      if (Buffer.byteLength(JSON.stringify(s.payload), 'utf8') > 64 * 1024) bad('A payload is over 64 KB', 'signals.payload');
    }
    const c = this.getCall(callId);
    const party = this.partyOf(c, meId);
    if (!party) throw new HttpError(404, { error: 'No such call' });
    if (c.status === 'ended') throw new HttpError(409, { code: 'ended', call: this.publicCall(c) });
    if (c.status === 'ringing') throw new HttpError(409, { code: 'ringing', call: this.publicCall(c) });
    if (deviceId !== this.recordedDevice(c, party)) throw new HttpError(403, { error: 'This device is not on the call' });
    c.heard[deviceId] = this.now();
    for (const s of list) {
      c.signals.push({ seq: (this.seq += 1), from: deviceId, kind: s.kind, payload: s.payload });
    }
    return { ok: true };
  }

  poll(meId, callId, body = {}) {
    const deviceId = body.deviceId;
    checkDevice(deviceId);
    const after = body.after === undefined ? 0 : body.after;
    if (!Number.isInteger(after) || after < 0) bad('after must be a whole number, 0 or more', 'after');
    // The time-outs are checked first, then the heartbeat is recorded (only
    // from the device recorded for that side).
    const c = this.getCall(callId);
    const party = this.partyOf(c, meId);
    if (!party) throw new HttpError(404, { error: 'No such call' });
    if (c.status !== 'ended' && deviceId === this.recordedDevice(c, party)) c.heard[deviceId] = this.now();
    // Signals only to the recorded device, and only while the call is active.
    const mineToRead = c.status === 'active' && deviceId === this.recordedDevice(c, party);
    const signals = mineToRead
      ? c.signals
          .filter((s) => s.seq > after && s.from !== deviceId)
          .slice(0, POLL_MAX)
          .map(({ seq, kind, payload }) => ({ seq, kind, payload }))
      : [];
    const cursor = signals.length > 0 ? signals[signals.length - 1].seq : after;
    return { call: this.publicCall(c), signals, cursor };
  }

  // ── Test helpers (not part of the contract) ──────────────────────────────

  // Put someone in a call with a third person, so calling them answers busy.
  makeBusy(identityId, withId) {
    const now = this.now();
    const a = this.person(identityId);
    const b = this.person(withId);
    const conv = this.dmBetween(identityId, withId);
    const c = {
      id: id('call'),
      conversationId: conv.id,
      video: false,
      from: { identityId: b.identityId, name: b.name },
      to: { identityId: a.identityId, name: a.name },
      status: 'active',
      endReason: null,
      callerDevice: 'dev-third',
      calleeDevice: 'dev-third-callee',
      createdAt: this.iso(now),
      answeredAt: this.iso(now),
      endedAt: null,
      createdMs: now,
      answeredMs: now,
      heard: {},
      signals: [],
      stats: {},
      // Kept alive by the test, not by polls.
      pinned: true
    };
    c.heard[c.callerDevice] = now + 1e9;
    c.heard[c.calleeDevice] = now + 1e9;
    this.calls.set(c.id, c);
    return c.id;
  }
}

// ── HTTP ───────────────────────────────────────────────────────────────────

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function route(book, meId, method, pathname, body, query) {
  let m;
  if (method === 'POST' && pathname === '/api/chat/sync') return [200, book.sync(meId, body)];
  if (method === 'POST' && pathname === '/api/chat/calls') return [201, book.create(meId, body)];
  if (method === 'POST' && (m = pathname.match(/^\/api\/chat\/calls\/([^/]+)\/(answer|end|signal|poll)$/))) {
    const callId = decodeURIComponent(m[1]);
    return [200, book[m[2]](meId, callId, body)];
  }
  if (method === 'GET' && (m = pathname.match(/^\/api\/chat\/conversations\/([^/]+)\/messages$/))) {
    const c = book.conversations.find((x) => x.id === decodeURIComponent(m[1]) && x.members.includes(meId));
    if (!c) throw new HttpError(404, { error: 'No such conversation' });
    return [200, book.messagePage(c.id, query)];
  }
  if (method === 'POST' && (m = pathname.match(/^\/api\/chat\/conversations\/([^/]+)\/read$/))) {
    const c = book.conversations.find((x) => x.id === decodeURIComponent(m[1]));
    if (c) c.readAt[meId] = book.iso();
    return [200, { ok: true }];
  }
  if (method === 'POST' && pathname.match(/^\/api\/chat\/conversations\/[^/]+\/typing$/)) return [200, { ok: true }];
  if (method === 'POST' && pathname === '/api/chat/messages') {
    let conv = body.conversationId ? book.conversations.find((x) => x.id === body.conversationId) : null;
    if (!conv && body.toIdentityId) conv = book.dmBetween(meId, body.toIdentityId);
    if (!conv) throw new HttpError(404, { error: 'No such conversation' });
    // The ! (attention-rules.js): the real server fixes the words and makes the
    // same person wait 30 seconds before asking the same conversation again.
    if (body.kind === 'attention') {
      const last = [...book.messages].reverse().find((x) => x.conversationId === conv.id && x.senderId === meId && x.kind === 'attention');
      if (last && book.now() - Date.parse(last.createdAt) < 30 * 1000) {
        throw new HttpError(429, { error: 'Give it a few seconds before asking again' });
      }
      return [201, book.publicMessage(book.addMessage({ conversationId: conv.id, senderId: meId, body: 'Wants your attention', kind: 'attention' }))];
    }
    return [201, book.publicMessage(book.addMessage({ conversationId: conv.id, senderId: meId, body: body.body }))];
  }
  if (method === 'GET' && pathname === '/api/chat/search') return [200, { results: [] }];
  if (method === 'GET' && pathname === '/api/chat/jobs') return [200, { jobs: [] }];
  if (method === 'GET' && pathname === '/api/chat/task-options') return [200, { labels: [] }];
  // Test helpers.
  if (method === 'POST' && pathname === '/__test/busy') return [200, { callId: book.makeBusy(body.identityId, body.withId) }];
  if (method === 'GET' && pathname === '/__test/state') {
    return [200, { calls: [...book.calls.values()].map((c) => ({ ...book.publicCall(c), stats: c.stats })), messages: book.messages }];
  }
  throw new HttpError(404, { error: 'Not found' });
}

// people: [{ identityId, name, port }]. Resolves to { book, ports, close() }.
async function startFake({ people, timeouts, iceServers, host = '127.0.0.1', log = null } = {}) {
  const list = people || [
    { identityId: 'p-dion', name: 'Dion Test', port: 47801 },
    { identityId: 'p-jd', name: 'JD Test', port: 47802 },
    { identityId: 'p-third', name: 'Third Person', port: null }
  ];
  const book = new CallBook({ people: list, timeouts, iceServers });
  const servers = [];
  const fake = { failNextOlder: false }; // set true: the next page of older messages fails
  const ports = {};
  for (const p of list) {
    if (p.port === null) continue; // a person with no Launcher (the busy test's third)
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://${host}`);
      const body = req.method === 'POST' || req.method === 'PATCH' ? await readJson(req) : {};
      let status = 200;
      let out;
      try {
        if (fake.failNextOlder && url.searchParams.has('before')) {
          fake.failNextOlder = false;
          throw new HttpError(500, { error: 'Pretend trouble' });
        }
        [status, out] = route(book, p.identityId, req.method, url.pathname, body, url.searchParams);
      } catch (err) {
        status = err instanceof HttpError ? err.status : 500;
        out = err instanceof HttpError ? err.body : { error: String(err && err.message) };
      }
      if (log) log(`${p.name} ${req.method} ${url.pathname} -> ${status}`);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(p.port, host, resolve);
    });
    ports[p.identityId] = server.address().port;
    servers.push(server);
  }
  return Object.assign(fake, {
    book,
    ports,
    close: () => Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
  });
}

module.exports = { CallBook, HttpError, startFake, DEFAULT_TIMEOUTS };

if (require.main === module) {
  startFake({ log: (line) => console.log(line) }).then(({ ports }) => {
    console.log('Fake ACOMS.Controller listening:', JSON.stringify(ports));
  });
}
