'use strict';

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------
// Voice, video and screen-share calls between two people in a direct message
// (Dion, 2026-12-04: "people just install launcher, log in, open chat and hit
// call"). The plan and the contract with ACOMS.Controller are in the master
// brain: design/2026-12-04-launcher-chat-calls.md.
//
// Who does what:
//   - ACOMS.Controller carries the ringing and the set-up messages (offer,
//     answer, network addresses), through chat's own requests — so the
//     Controller cookie rides along and nothing here holds a credential.
//   - This module is the call's state machine: idle, outgoing-ringing,
//     incoming-ringing, connecting, active, ended. It does all the server
//     traffic and relays set-up messages to and from the call window.
//   - The call window (call.html) owns the WebRTC connection: the voice,
//     camera and screen go straight between the two Launchers, or through
//     Cloudflare's relay when the networks will not let them meet.
//
// The call window runs in a session of its own (PARTITION), and only that
// session may use the microphone, camera and screen capture, and only for the
// Launcher's own call.html. The portals' session is not touched.

const {
  app,
  BrowserWindow,
  ipcMain,
  session,
  desktopCapturer,
  powerSaveBlocker,
  systemPreferences
} = require('electron');
const path = require('path');
const crypto = require('crypto');
const popup = require('./popup');
const store = require('./store');
const R = require('./call-rules');

const PARTITION = 'persist:acoms-call';
const CALL_PAGE = 'call.html';
// A fresh id each time the Launcher starts, so a person with two PCs rings on
// both and talks on one.
const deviceId = `dev_${crypto.randomBytes(9).toString('hex')}`;

let request = null; // chat's request(): (path, { method, body }) => { ok, data } | { ok: false, ... }
let chatSnapshot = () => ({});
let openChatAt = () => {};
let refreshConversation = () => {};
let listeners = [];

let cur = null; // the call this Launcher is on (or just ended), see newCall()
const handledRings = new Set(); // incoming calls already shown or dealt with
const missedShown = new Set(); // calls a "Missed call" card has been raised for

let win = null;
let winReady = false;
let winEnded = false; // the window has shown a call's end (its page is finished with)
let sizeTimer = null;
let lastSources = new Map();
let pendingSource = null;
let devHooks = null; // the dev-only autopilot (call-autotest.js)
let displayRequests = 0; // screen shares served by our own picker (for the autopilot)
let deviceTest = false; // the window is open as "Check microphone and camera", no call
// Screens and windows to share, kept a few seconds so reopening the picker is
// instant: { 'screen:0' | 'screen:1' | 'window:0' | 'window:1' -> { at, list } }
// (the number says whether it has thumbnails).
const sourceCache = new Map();
const SOURCE_CACHE_MS = 5000; // names
const PICTURE_CACHE_MS = 30000; // pictures, fetched in the background when a call connects

// Developer overrides for the smoke test, honoured only when running from
// source: force every call through the relay, shorten the 30 s give-up, and
// stop the caller restarting by itself (so the callee's "restart" request is
// what brings the call back).
function devOptions() {
  if (app.isPackaged) return null;
  const ms = Number(process.env.ACOMS_CALL_GIVE_UP_MS);
  return {
    forceRelay: process.env.ACOMS_CALL_FORCE_RELAY === '1',
    giveUpMs: Number.isFinite(ms) && ms > 0 ? ms : null,
    noSelfRestart: process.env.ACOMS_CALL_NO_SELF_RESTART === '1',
    noRestartRequest: process.env.ACOMS_CALL_NO_RESTART_REQUEST === '1',
    shareMax: process.env.ACOMS_CALL_SHARE_MAX || null
  };
}

// ── State ──────────────────────────────────────────────────────────────────

function meId() {
  const snap = chatSnapshot() || {};
  return snap.me ? snap.me.identityId : null;
}

function isOver(c) {
  return !c || c.state === 'ended' || c.state === 'idle';
}

// kind 'dm' is a call with one person; 'room' is a call in a room (up to five
// people, 2026-12-09), where `other` carries the room's name and `room` its
// conversation.
function newCall({ kind = 'dm', room = null, role, call = null, other, video, state, words }) {
  return {
    kind,
    room,
    // Counts up when this Launcher joins a room call, so an answer to a poll
    // sent before the join is not mistaken for news.
    epoch: 0,
    sig: '',
    role,
    call,
    other: { identityId: other.identityId, name: other.name || 'Someone' },
    video: Boolean(video),
    state,
    words: words || '',
    detail: '',
    iceServers: [],
    relay: false,
    peerReady: false,
    cursor: 0,
    pollTimer: null,
    pollUnsupported: false,
    outbox: [],
    flushTimer: null,
    flushing: false,
    inbox: [],
    cancelPending: false,
    closeTimer: null,
    blocker: null,
    reconnecting: false,
    stats: { startedAt: null, connectedAt: null, route: null, reconnects: 0, quality: null }
  };
}

// What the chat window needs: who I am in a call with, if anyone.
function summary() {
  if (!cur || isOver(cur)) return { state: cur ? cur.state : 'idle', withId: null, conversationId: null };
  return {
    state: cur.state,
    withId: cur.other.identityId,
    conversationId: cur.room ? cur.room.conversationId : cur.call ? cur.call.conversationId : null,
    room: cur.kind === 'room',
    video: cur.video
  };
}

// A room call: who else is in it (each with whether this Launcher makes the
// offer), who it is still ringing for, and the words while waiting alone.
function roomView(c) {
  const me = meId();
  const mine = R.roomMember(c.call, me);
  const live = c.state === 'connecting' || c.state === 'active';
  const peers = live && c.call ? R.roomPeers(c.call, me) : [];
  const ringing = live && c.call ? R.roomRinging(c.call, me) : [];
  let words = c.words;
  if (c.state === 'active' && peers.length === 0) {
    words = ringing.length > 0 ? `Calling ${R.peopleWords(ringing)}…` : 'Waiting for others to join';
  }
  return {
    group: { name: c.room.name, conversationId: c.room.conversationId, max: (c.call && c.call.max) || 5 },
    me: { identityId: me, session: mine ? mine.session : 0 },
    peers,
    ringing,
    words
  };
}

function view() {
  if (!cur && deviceTest) {
    return { state: 'device-test', other: null, devices: store.getCallDevices(), platform: process.platform, dev: devOptions() };
  }
  if (!cur) return null;
  return {
    state: cur.state,
    role: cur.role,
    other: cur.other,
    video: cur.video,
    words: cur.words,
    detail: cur.detail,
    peerReady: cur.peerReady,
    iceServers: cur.iceServers,
    relay: cur.relay,
    connectedAt: cur.stats.connectedAt,
    callId: cur.call ? cur.call.id : null,
    devices: store.getCallDevices(),
    platform: process.platform,
    autotest: devHooks ? devHooks.role : null,
    dev: devOptions(),
    ...(cur.kind === 'room' ? roomView(cur) : {})
  };
}

function push() {
  if (win && !win.isDestroyed() && winReady) win.webContents.send('call:state', view());
  const s = summary();
  for (const fn of listeners) {
    try {
      fn(s);
    } catch (err) {
      console.error('calls listener failed:', err.message);
    }
  }
}

function onChanged(fn) {
  listeners.push(fn);
  return () => {
    listeners = listeners.filter((f) => f !== fn);
  };
}

function currentStats(c) {
  return R.endStats({
    startedAt: c.stats.startedAt,
    connectedAt: c.stats.connectedAt,
    endedAt: Date.now(),
    route: c.stats.route,
    reconnects: c.stats.reconnects,
    quality: c.stats.quality
  });
}

// ── The call window ─────────────────────────────────────────────────────────

function isCallUrl(url) {
  return typeof url === 'string' && /^file:/i.test(url) && url.split(/[?#]/)[0].endsWith(`/${CALL_PAGE}`);
}

function isCallPage(contents) {
  return Boolean(
    contents && win && !win.isDestroyed() && contents === win.webContents && isCallUrl(contents.getURL())
  );
}

function fromWindow(event) {
  return Boolean(win && !win.isDestroyed() && event.sender === win.webContents);
}

function ensureWindow() {
  if (win && !win.isDestroyed()) return win;
  const size = store.getCallWindowSize() || { width: 760, height: 560 };
  winReady = false;
  win = new BrowserWindow({
    width: size.width,
    height: size.height,
    minWidth: 420,
    minHeight: 360,
    show: false,
    title: 'ACOMS Call',
    backgroundColor: '#0f1419',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'call-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      partition: PARTITION,
      // The ring is played before anyone has clicked anything.
      autoplayPolicy: 'no-user-gesture-required',
      // A call behind other windows must keep its media and timers running.
      backgroundThrottling: false
    }
  });
  if (process.platform !== 'darwin') win.removeMenu();
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, CALL_PAGE));

  const me = win;
  me.on('resize', () => {
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(() => {
      if (me.isDestroyed() || me.isMaximized() || me.isFullScreen()) return;
      const [width, height] = me.getSize();
      store.setCallWindowSize({ width, height });
    }, 600);
  });
  // Minimised or hidden: the other side stops sending pictures until it is
  // back (the page's own visibilitychange can lag; this is the sure signal).
  for (const [evt, visible] of [['minimize', false], ['hide', false], ['restore', true], ['show', true]]) {
    me.on(evt, () => {
      if (winReady && !me.isDestroyed()) me.webContents.send('call:command', { cmd: 'visibility', visible });
    });
  }
  // Closing the window is hanging up (or declining, or cancelling).
  me.on('close', () => {
    if (cur && !isOver(cur)) hangup();
  });
  me.on('closed', () => {
    if (win === me) {
      win = null;
      winReady = false;
      deviceTest = false;
    }
    if (cur && isOver(cur)) clearCurrent();
  });
  return win;
}

// A window that has shown one call ending has stopped its microphone and
// closed its connections for good. The next call (joining a room's call
// again a moment after leaving it, say) gets a fresh window.
function freshWindow() {
  if (winEnded && win && !win.isDestroyed()) {
    const old = win;
    win = null;
    winReady = false;
    old.destroy();
  }
  winEnded = false;
}

function showWindow({ ringing = false, focus = true } = {}) {
  const w = ensureWindow();
  const reveal = () => {
    if (w.isDestroyed()) return;
    if (w.isMinimized()) w.restore();
    // Always on top only while ringing; once answered it is a normal window.
    w.setAlwaysOnTop(ringing, ringing ? 'floating' : 'normal');
    if (focus) {
      w.show();
      w.focus();
    } else {
      w.showInactive();
    }
  };
  if (winReady) reveal();
  else w.webContents.once('did-finish-load', reveal);
}

// "Check microphone and camera", from chat, before any call. During a call
// it is the call's own Settings.
function openDeviceTest() {
  if (cur && !isOver(cur)) {
    focus();
    if (winReady) win.webContents.send('call:command', { cmd: 'settings', open: true });
    return;
  }
  if (cur) clearCurrent();
  freshWindow();
  deviceTest = true;
  showWindow({ ringing: false, focus: true });
  push();
}

function focus() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

function closeWindowSoon(c) {
  clearTimeout(c.closeTimer);
  c.closeTimer = setTimeout(() => {
    if (cur !== c) return;
    if (win && !win.isDestroyed()) win.close();
    else clearCurrent();
  }, R.ENDED_SHOW_MS);
}

function clearCurrent() {
  if (!cur) return;
  stopTimers(cur);
  clearTimeout(cur.closeTimer);
  cur = null;
  push();
}

// ── Server traffic ─────────────────────────────────────────────────────────

const callPath = (c, what) =>
  `/api/chat/${c.kind === 'room' ? 'room-calls' : 'calls'}/${encodeURIComponent(c.call.id)}/${what}`;

function stopTimers(c) {
  clearTimeout(c.pollTimer);
  c.pollTimer = null;
  clearTimeout(c.flushTimer);
  c.flushTimer = null;
  if (c.blocker !== null && powerSaveBlocker.isStarted(c.blocker)) powerSaveBlocker.stop(c.blocker);
  c.blocker = null;
}

// Keep the screen awake while a call is being made or held.
function keepAwake(c) {
  if (c.blocker === null) c.blocker = powerSaveBlocker.start('prevent-display-sleep');
}

function schedulePoll(c, ms) {
  clearTimeout(c.pollTimer);
  if (cur !== c || isOver(c) || !c.call) return;
  if (c.state === 'incoming-ringing' && c.pollUnsupported) return; // sync watches it instead
  c.pollTimer = setTimeout(() => pollOnce(c), ms === undefined ? R.pollDelayMs(c.state, c.reconnecting) : ms);
}

async function pollOnce(c) {
  if (cur !== c || isOver(c) || !c.call) return;
  const epoch = c.epoch;
  const res = await request(callPath(c, 'poll'), { method: 'POST', body: { deviceId, after: c.cursor } });
  if (cur !== c || isOver(c)) return;
  if (c.kind === 'room') {
    // Asked before this Launcher joined: what it says is already old.
    if (epoch === c.epoch) roomPolled(c, res);
    const more = res.ok && res.data && Array.isArray(res.data.signals) && res.data.signals.length >= R.POLL_MAX_SIGNALS;
    schedulePoll(c, more ? 0 : undefined);
    return;
  }
  if (res.ok && res.data) {
    const signals = Array.isArray(res.data.signals) ? res.data.signals : [];
    if (signals.length > 0) {
      const top = Math.max(...signals.map((s) => Number(s.seq) || 0));
      c.cursor = Number.isFinite(res.data.cursor) ? res.data.cursor : Math.max(c.cursor, top);
      deliver(c, signals.map((s) => ({ kind: s.kind, payload: s.payload })));
    } else if (Number.isFinite(res.data.cursor)) {
      c.cursor = res.data.cursor;
    }
    if (res.data.call) applyCall(c, res.data.call);
  } else if (c.state === 'incoming-ringing' && (res.httpStatus === 403 || res.httpStatus === 404)) {
    // A server that only lets the two devices on a call poll it: the ring is
    // then watched through sync alone.
    c.pollUnsupported = true;
  }
  // A failed poll during a call is not the end of it: the voice and video go
  // directly between the two Launchers. The server ends it as "lost" if it
  // stops hearing from us for 40 seconds, and the next poll that gets through
  // says so. A full poll (the server's 200 cap) means more are waiting.
  const full = res.ok && res.data && Array.isArray(res.data.signals) && res.data.signals.length >= R.POLL_MAX_SIGNALS;
  schedulePoll(c, full ? 0 : undefined);
}

// A room call's poll: who is in it first (the window makes or drops its
// connections), then the set-up messages addressed to me.
function roomPolled(c, res) {
  if (res.ok && res.data) {
    if (res.data.call) applyRoomCall(c, res.data.call);
    if (cur !== c || isOver(c)) return;
    // Not in it on this Launcher yet (still ringing, or the join is on its
    // way): nothing is taken, so nothing is lost before the window is ready.
    if (!c.peerReady) return;
    const signals = Array.isArray(res.data.signals) ? res.data.signals : [];
    if (signals.length > 0) {
      const top = Math.max(...signals.map((s) => Number(s.seq) || 0));
      c.cursor = Number.isFinite(res.data.cursor) ? res.data.cursor : Math.max(c.cursor, top);
      deliver(
        c,
        signals.map((s) => ({ kind: s.kind, payload: s.payload, from: s.from, fromSession: s.fromSession }))
      );
    }
  } else if (res.httpStatus === 404 && c.state === 'incoming-ringing') {
    // Taken out of the room while it rang.
    c.state = 'ended';
    c.words = 'The call stopped ringing';
    afterEnd(c, { quick: true });
  }
}

function deliver(c, signals) {
  if (win && !win.isDestroyed() && winReady) win.webContents.send('call:signals', signals);
  else c.inbox.push(...signals);
}

// Offers, answers and restart requests go at once; network addresses
// (candidates, which come in bursts) are gathered for 250 ms.
function queueSignal(c, kind, payload, to) {
  if (cur !== c || isOver(c)) return;
  c.outbox.push(to ? { to: to.id, toSession: to.session, kind, payload } : { kind, payload });
  if (kind !== 'candidate') {
    clearTimeout(c.flushTimer);
    c.flushTimer = null;
    flush(c);
    return;
  }
  if (!c.flushTimer) c.flushTimer = setTimeout(() => flush(c), R.SIGNAL_BATCH_MS);
}

async function flush(c) {
  c.flushTimer = null;
  if (cur !== c || isOver(c) || !c.call || c.outbox.length === 0) return;
  if (c.flushing) {
    c.flushTimer = setTimeout(() => flush(c), R.SIGNAL_BATCH_MS);
    return;
  }
  c.flushing = true;
  const batches = R.batchSignals(c.outbox);
  c.outbox = [];
  try {
    for (let i = 0; i < batches.length; i += 1) {
      const res = await request(callPath(c, 'signal'), { method: 'POST', body: { deviceId, signals: batches[i] } });
      if (res.ok) {
        // The other side's reply is likely on its way: look straight away.
        schedulePoll(c, 0);
        continue;
      }
      if ([400, 403, 404, 409, 413].includes(res.httpStatus)) {
        return; // refused for good: the poll will say why
      }
      // Unreachable for a moment: keep them, in order, and try again.
      c.outbox = [...batches.slice(i).flat(), ...c.outbox];
      if (!c.flushTimer) c.flushTimer = setTimeout(() => flush(c), 1000);
      return;
    }
  } finally {
    c.flushing = false;
  }
}

// The server's view of the call has changed.
function applyCall(c, call) {
  c.call = call;
  const st = R.localStateFor(call, meId(), deviceId);
  if (st === 'ended') {
    endedRemotely(c, call);
    return;
  }
  if (st === 'elsewhere') {
    // Answered on my other PC: this one simply stops ringing.
    c.state = 'ended';
    c.words = 'Answered on another computer';
    afterEnd(c, { quick: true });
    return;
  }
  if (c.state === 'outgoing-ringing' && st === 'connecting') {
    c.state = 'connecting';
    c.words = 'Connecting…';
    c.stats.startedAt = Date.now();
    c.peerReady = true;
    keepAwake(c);
    if (win && !win.isDestroyed()) win.setAlwaysOnTop(false);
    push();
  }
}

// A room call as the server has it now.
function applyRoomCall(c, call) {
  c.call = call;
  const me = meId();
  const st = R.roomLocalState(call, me, deviceId);
  if (c.state === 'incoming-ringing') {
    if (st === 'ringing') return;
    const mine = R.roomMember(call, me);
    c.state = 'ended';
    if (st === 'elsewhere') {
      c.words = 'Answered on another computer';
      afterEnd(c, { quick: true });
    } else if (st === 'ended' || (mine && mine.state === 'missed')) {
      // Nobody picked up here: say so (once), as for any missed call.
      c.words = `Missed call in ${c.room.name}`;
      notifyMissed(roomMissed(c, call));
      afterEnd(c, { quick: st !== 'ended' });
    } else {
      c.words = 'The call stopped ringing';
      afterEnd(c, { quick: true });
    }
    return;
  }
  if (c.state !== 'connecting' && c.state !== 'active') return;
  // The join is still on its way: its own answer says how it went.
  if (!c.peerReady || st === 'ringing') return;
  if (st === 'in') {
    // Someone joined or left: the window is told who is in it now.
    const sig = JSON.stringify([R.roomPeers(call, me), R.roomRinging(call, me)]);
    if (sig !== c.sig) {
      c.sig = sig;
      push();
    }
    return;
  }
  c.state = 'ended';
  if (st === 'elsewhere') c.words = 'You joined on another computer';
  else if (st === 'ended') c.words = 'Call ended';
  else {
    c.words = 'The connection was lost';
    c.detail = 'The network dropped for too long to carry on. You can join again from the room.';
  }
  postEnd(c, null);
  afterEnd(c);
}

// A room call nobody answered here, shaped for the "Missed call" card.
function roomMissed(c, call) {
  return {
    id: call.id,
    video: call.video,
    conversationId: call.conversationId,
    from: { identityId: call.startedBy.identityId, name: `${R.firstName(call.startedBy.name)} in ${c.room.name}` }
  };
}

function endedRemotely(c, call) {
  const was = c.state;
  c.state = 'ended';
  c.words = R.endWords(call, meId());
  c.detail = R.endDetail(call);
  if (was === 'incoming-ringing' && ['missed', 'cancelled'].includes(call.endReason)) notifyMissed(call);
  // The other side ended it, or the server did. Our end still goes in, with
  // this side's numbers (the server keeps both sides').
  if (was === 'connecting' || was === 'active') postEnd(c, null);
  afterEnd(c);
}

function afterEnd(c, { quick = false } = {}) {
  winEnded = true;
  stopTimers(c);
  push();
  if (c.call) refreshConversation(c.call.conversationId, c.other.identityId);
  if (quick) {
    if (win && !win.isDestroyed()) win.close();
    else clearCurrent();
    return;
  }
  closeWindowSoon(c);
}

async function postEnd(c, reason) {
  if (!c.call) return null;
  if (c.kind === 'room') {
    // Declining stops the ring; anything else is leaving (the call carries on
    // for the others, and ends when the last person leaves).
    const res = await request(callPath(c, reason === 'decline' ? 'decline' : 'leave'), {
      method: 'POST',
      body: { deviceId, stats: currentStats(c) }
    });
    refreshConversation(c.room.conversationId, null);
    return res;
  }
  const stats = currentStats(c);
  const res = await request(callPath(c, 'end'), {
    method: 'POST',
    body: { deviceId, ...(reason === 'failed' ? { reason: 'failed' } : {}), stats }
  });
  if (c.call) refreshConversation(c.call.conversationId, c.other.identityId);
  return res;
}

// ── Starting, answering, ending ────────────────────────────────────────────

async function start(identityId, video) {
  if (!request) return { ok: false, error: 'Chat is not set up in this Launcher' };
  if (cur && !isOver(cur)) {
    if (cur.other.identityId === identityId) {
      focus();
      return { ok: true };
    }
    return { ok: false, error: 'You are already in a call' };
  }
  const snap = chatSnapshot() || {};
  if (!snap.me) return { ok: false, error: 'Sign in to ACOMS.Controller to make calls' };
  if (!R.callsOn(snap.me)) return { ok: false, error: 'Calls are not switched on for you yet' };
  const person = (snap.people || []).find((p) => p.identityId === identityId);
  const buttons = R.callButtons(person, summary());
  if (!person || !buttons.enabled) return { ok: false, error: buttons.reason || 'They cannot be called' };

  if (cur) clearCurrent();
  freshWindow();
  deviceTest = false;
  const c = newCall({
    role: 'caller',
    other: person,
    video,
    state: 'outgoing-ringing',
    words: 'Calling…'
  });
  cur = c;
  showWindow({ ringing: false, focus: true });
  push();

  const res = await request('/api/chat/calls', {
    method: 'POST',
    body: { toIdentityId: identityId, video: Boolean(video), deviceId }
  });
  if (cur !== c) return { ok: false };

  if (res.ok && res.data && res.data.call) {
    c.call = res.data.call;
    c.iceServers = Array.isArray(res.data.iceServers) ? res.data.iceServers : [];
    c.relay = res.data.relay === true;
    if (c.cancelPending) {
      postEnd(c, null);
      return { ok: true };
    }
    keepAwake(c);
    push();
    schedulePoll(c, 0);
    return { ok: true };
  }
  if (c.cancelPending) return { ok: false };

  const data = res.data || {};
  if (res.httpStatus === 409 && data.code === 'incoming' && data.call) {
    // They rang me at the same moment: answer theirs instead.
    c.role = 'callee';
    c.call = data.call;
    c.other = { identityId: data.call.from.identityId, name: data.call.from.name };
    c.state = 'incoming-ringing';
    handledRings.add(data.call.id);
    answer(video);
    return { ok: true };
  }
  c.state = 'ended';
  if (res.httpStatus === 409 && data.code === 'busy') {
    c.words = `${R.firstName(person.name)} is on another call`;
    c.detail = 'They will see that you tried to call.';
  } else if (res.state === 'signIn') {
    c.words = 'Sign in to ACOMS.Controller to make calls';
  } else if (res.httpStatus === 404) {
    c.words = `${R.firstName(person.name)} cannot be called`;
    c.detail = 'They have not been on chat yet.';
  } else {
    c.words = 'Could not start the call';
    c.detail = res.message || '';
  }
  afterEnd(c);
  return { ok: false, error: c.words };
}

// ── Room calls ─────────────────────────────────────────────────────────────

function roomConversation(conversationId) {
  const snap = chatSnapshot() || {};
  return (snap.conversations || []).find((x) => x && x.id === conversationId && x.room) || null;
}

// I am in the room's call on this Launcher (started or joined).
function enterRoom(c, data) {
  c.call = data.call;
  c.iceServers = Array.isArray(data.iceServers) ? data.iceServers : [];
  c.relay = data.relay === true;
  c.epoch += 1;
  c.cursor = 0;
  c.state = 'active';
  c.words = '';
  c.peerReady = true;
  c.stats.startedAt = Date.now();
  handledRings.add(c.call.id);
  keepAwake(c);
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(false);
  push();
  schedulePoll(c, 0);
}

function roomRefusal(c, res) {
  const data = res.data || {};
  c.state = 'ended';
  if (res.httpStatus === 409 && data.code === 'full') {
    c.words = 'The call is full';
    c.detail = `${(data.call && data.call.max) || 5} people are already in it. Try again when someone leaves.`;
  } else if (res.httpStatus === 409 && data.code === 'gone') {
    c.words = 'The call has ended';
  } else if (data.code === 'alone') {
    c.words = 'Nobody else in this room can be called yet';
  } else if (res.state === 'signIn') {
    c.words = 'Sign in to ACOMS.Controller to make calls';
  } else {
    c.words = 'Could not join the call';
    c.detail = res.message || '';
  }
  afterEnd(c);
}

// Start a call in a room, or join the one that is going.
async function startRoom(conversationId, video) {
  if (!request) return { ok: false, error: 'Chat is not set up in this Launcher' };
  if (cur && !isOver(cur)) {
    if (cur.kind === 'room' && cur.room.conversationId === conversationId) {
      focus();
      return { ok: true };
    }
    return { ok: false, error: 'You are already in a call' };
  }
  const snap = chatSnapshot() || {};
  if (!snap.me) return { ok: false, error: 'Sign in to ACOMS.Controller to make calls' };
  if (!R.roomCallsOn(snap.me)) return { ok: false, error: 'Calls in rooms are not switched on yet' };
  const conv = roomConversation(conversationId);
  if (!conv) return { ok: false, error: 'That room is not there any more' };

  if (cur) clearCurrent();
  freshWindow();
  deviceTest = false;
  const c = newCall({
    kind: 'room',
    room: { conversationId, name: conv.room.name },
    role: 'caller',
    other: { identityId: null, name: conv.room.name },
    video,
    state: 'connecting',
    words: 'Starting the call…'
  });
  cur = c;
  showWindow({ ringing: false, focus: true });
  push();

  const res = await request('/api/chat/room-calls', {
    method: 'POST',
    body: { conversationId, video: Boolean(video), deviceId }
  });
  if (cur !== c) return { ok: false };
  const got = res.ok && res.data && res.data.call;
  if (c.cancelPending || c.state === 'ended') {
    // Closed while it was being made: leave what was just joined.
    if (got) {
      c.call = res.data.call;
      postEnd(c, null);
    }
    return { ok: false };
  }
  if (got) {
    enterRoom(c, res.data);
    return { ok: true };
  }
  roomRefusal(c, res);
  return { ok: false, error: c.words };
}

function showRoomRing(call) {
  handledRings.add(call.id);
  deviceTest = false;
  if (cur) clearCurrent();
  freshWindow();
  const conv = roomConversation(call.conversationId);
  const name = conv ? conv.room.name : 'Room';
  const c = newCall({
    kind: 'room',
    room: { conversationId: call.conversationId, name },
    role: 'callee',
    call,
    other: { identityId: null, name },
    video: call.video,
    state: 'incoming-ringing',
    words: `${R.firstName(call.startedBy && call.startedBy.name)} is calling: ${call.video ? 'video' : 'voice'} call`
  });
  cur = c;
  showWindow({ ringing: true, focus: false });
  push();
  schedulePoll(c, 0);
}

async function answerRoom(c, withVideo) {
  c.video = Boolean(withVideo);
  c.state = 'connecting';
  c.words = 'Joining…';
  showWindow({ ringing: false, focus: true });
  push();
  const res = await request(callPath(c, 'join'), { method: 'POST', body: { deviceId } });
  if (cur !== c) return;
  const got = res.ok && res.data && res.data.call;
  if (c.state === 'ended') {
    if (got) postEnd(c, null); // hung up while joining: leave again
    return;
  }
  if (got) enterRoom(c, res.data);
  else roomRefusal(c, res);
}

function showRing(call) {
  handledRings.add(call.id);
  deviceTest = false;
  if (cur) clearCurrent();
  freshWindow();
  const c = newCall({
    role: 'callee',
    call,
    other: call.from,
    video: call.video,
    state: 'incoming-ringing',
    words: `Incoming ${call.video ? 'video' : 'voice'} call`
  });
  cur = c;
  // Rings in front of everything, but does not take the keyboard from
  // whatever the person is typing into.
  showWindow({ ringing: true, focus: false });
  push();
  schedulePoll(c, 0);
}

async function answer(withVideo) {
  const c = cur;
  if (!c || c.state !== 'incoming-ringing' || !c.call) return;
  if (c.kind === 'room') {
    answerRoom(c, withVideo);
    return;
  }
  c.video = Boolean(withVideo);
  c.state = 'connecting';
  c.words = 'Connecting…';
  c.stats.startedAt = Date.now();
  handledRings.add(c.call.id);
  showWindow({ ringing: false, focus: true });
  push();

  const res = await request(callPath(c, 'answer'), { method: 'POST', body: { deviceId } });
  if (cur !== c || c.state === 'ended') return;
  if (res.ok && res.data && res.data.call) {
    c.call = res.data.call;
    c.iceServers = Array.isArray(res.data.iceServers) ? res.data.iceServers : [];
    c.relay = res.data.relay === true;
    c.peerReady = true;
    keepAwake(c);
    push();
    schedulePoll(c, 0);
    return;
  }
  const data = res.data || {};
  c.state = 'ended';
  if (res.httpStatus === 409 && data.code === 'gone' && data.call) {
    const other = data.call.status === 'active' && data.call.calleeDevice !== deviceId;
    c.words = other ? 'Answered on another computer' : R.endWords(data.call, meId());
  } else {
    c.words = 'Could not answer the call';
    c.detail = res.message || '';
  }
  afterEnd(c);
}

// Hang up, decline or cancel — whichever the state makes it.
async function hangup(reason) {
  const c = cur;
  if (!c || isOver(c)) return;
  const was = c.state;
  c.state = 'ended';
  if (was === 'incoming-ringing') c.words = 'You declined the call';
  else if (c.kind === 'room') c.words = 'You left the call';
  else if (was === 'outgoing-ringing') c.words = 'Call cancelled';
  else if (reason === 'failed' && c.stats.connectedAt !== null) {
    // It was talking, then could not get back within 30 seconds.
    c.words = 'The connection was lost';
    c.detail = 'The network dropped for too long to carry on.';
  } else if (reason === 'failed') {
    c.words = 'Could not connect';
    c.detail = R.endDetail({ endReason: 'failed' });
  } else c.words = 'Call ended';
  if (c.call) handledRings.add(c.call.id);
  afterEnd(c);
  if (!c.call) {
    c.cancelPending = true; // the call is still being made; ended when it is
    return;
  }
  const how = c.kind === 'room' && was === 'incoming-ringing' ? 'decline' : reason === 'failed' ? 'failed' : null;
  const res = await postEnd(c, how);
  if (res && res.ok && res.data && res.data.call) c.call = res.data.call;
}

// ── Sync and chat ──────────────────────────────────────────────────────────

// Every chat sync: { me, calls } where calls are the ones ringing for me
// (undefined from a Controller without calls).
function onSync({ me, calls, roomCalls }) {
  if (!Array.isArray(calls) || !me) return;
  const rooms = Array.isArray(roomCalls) ? roomCalls : [];
  if (cur && cur.kind === 'room') {
    // A room call ringing here that sync no longer lists as ringing for me:
    // the poll says why.
    if (cur.state === 'incoming-ringing' && cur.call) {
      const now = rooms.find((x) => x && x.id === cur.call.id);
      if (!now || R.roomLocalState(now, me.identityId, deviceId) !== 'ringing') pollOnce(cur);
      return;
    }
    if (!isOver(cur)) return;
  }
  if (cur && cur.state === 'incoming-ringing' && cur.call && !calls.some((x) => x.id === cur.call.id)) {
    // It stopped ringing. The poll says why; if this server will not let me
    // poll a call I have not answered, just stop the ring quietly (a missed
    // call still arrives as a chat line).
    if (cur.pollUnsupported) {
      cur.state = 'ended';
      cur.words = 'The call stopped ringing';
      afterEnd(cur, { quick: true });
    } else {
      pollOnce(cur);
    }
    return;
  }
  if (cur && !isOver(cur)) return;
  const ring = R.ringToShow(calls, me.identityId, handledRings);
  if (ring) {
    showRing(ring);
    return;
  }
  const roomRing = R.roomRingToShow(rooms, me.identityId, handledRings);
  if (roomRing) showRoomRing(roomRing);
}

function notifyMissed(call) {
  if (!call || missedShown.has(call.id)) return;
  missedShown.add(call.id);
  const name = (call.from && call.from.name) || 'Someone';
  popup.show({
    kind: 'chat',
    label: 'ACOMS Chat',
    title: `Missed call from ${name}`,
    body: `Missed ${call.video ? 'video' : 'voice'} call`,
    name,
    key: `missed-call:${call.id}`,
    sticky: true,
    onClick: () => openChatAt(call.conversationId)
  });
}

// A "call" message chat saw arrive: a missed call from someone else pops up
// (once — the ring itself may already have raised the card).
function onCallMessage(message) {
  const me = meId();
  if (!R.isMissedFor(message, me)) return;
  const info = R.callInfo(message);
  notifyMissed({
    id: info.id || message.id,
    video: info.video,
    conversationId: message.conversationId,
    from: { identityId: message.senderId, name: message.senderName }
  });
}

// ── The call window's requests ─────────────────────────────────────────────

function registerIpc() {
  ipcMain.on('call:ready', (event) => {
    if (!fromWindow(event)) return;
    winReady = true;
    push();
    if (cur && cur.inbox.length > 0) {
      const list = cur.inbox;
      cur.inbox = [];
      win.webContents.send('call:signals', list);
    }
  });
  ipcMain.on('call:answer', (event, withVideo) => {
    if (fromWindow(event)) answer(withVideo === true);
  });
  ipcMain.on('call:hangup', (event) => {
    if (fromWindow(event)) hangup();
  });
  ipcMain.on('call:failed', (event) => {
    // In a room call one connection failing is not the call failing.
    if (fromWindow(event) && !(cur && cur.kind === 'room')) hangup('failed');
  });
  ipcMain.on('call:remote-bye', (event) => {
    // The other side said goodbye on the data channel: end now rather than
    // wait for the next poll.
    if (!fromWindow(event) || !cur || isOver(cur)) return;
    const c = cur;
    if (c.kind === 'room') {
      // One person left; the call carries on. Ask who is in it now.
      schedulePoll(c, 0);
      return;
    }
    c.state = 'ended';
    c.words = 'Call ended';
    postEnd(c, null);
    afterEnd(c);
  });
  ipcMain.on('call:signal', (event, kind, payload, to) => {
    if (!fromWindow(event) || !cur) return;
    if (!['offer', 'answer', 'candidate', 'restart'].includes(kind)) return;
    // In a room call every set-up message says who it is for.
    let target = null;
    if (cur.kind === 'room') {
      if (!to || typeof to.id !== 'string' || !Number.isInteger(to.session)) return;
      target = { id: to.id, session: to.session };
    }
    queueSignal(cur, kind, payload && typeof payload === 'object' ? JSON.parse(JSON.stringify(payload)) : null, target);
  });
  ipcMain.on('call:connected', (event, info) => {
    if (!fromWindow(event) || !cur || isOver(cur)) return;
    if (cur.stats.connectedAt === null) cur.stats.connectedAt = Date.now();
    if (info && (info.route === 'direct' || info.route === 'relay')) cur.stats.route = info.route;
    if (cur.state === 'connecting' && cur.kind !== 'room') {
      cur.state = 'active';
      cur.words = '';
    }
    push();
  });
  ipcMain.on('call:stats', (event, info) => {
    if (!fromWindow(event) || !cur || !info) return;
    if (info.route === 'direct' || info.route === 'relay') cur.stats.route = info.route;
    if (Number.isFinite(info.reconnects)) cur.stats.reconnects = info.reconnects;
    if (info.quality && typeof info.quality === 'object') cur.stats.quality = R.cleanQuality(info.quality);
    if (typeof info.reconnecting === 'boolean' && info.reconnecting !== cur.reconnecting) {
      cur.reconnecting = info.reconnecting;
      if (cur.reconnecting) schedulePoll(cur, 0); // set-up messages are flying again
    }
  });
  ipcMain.on('call:close', (event) => {
    if (fromWindow(event) && win && !win.isDestroyed()) win.close();
  });
  ipcMain.on('call:open-chat', (event) => {
    if (!fromWindow(event) || !cur) return;
    const id = cur.room ? cur.room.conversationId : cur.call ? cur.call.conversationId : null;
    if (id) openChatAt(id);
  });
  ipcMain.handle('call:save-device', (event, kind, device) => {
    if (!fromWindow(event)) return null;
    const d =
      device && typeof device === 'object'
        ? { id: String(device.id || ''), label: String(device.label || '') }
        : null;
    return store.setCallDevice(String(kind || ''), d);
  });
  // Screens and windows to share, with thumbnails, for the window's own picker.
  // Screens and windows to share, for the window's own picker. Asked for in
  // four steps so the picker is never empty: names (instant), then pictures,
  // screens before windows — on a busy PC the pictures of 30 windows can take
  // seven seconds. Kept for a few seconds so reopening the picker is instant.
  ipcMain.handle('call:sources', async (event, kind, withThumbs) => {
    if (!fromWindow(event)) return [];
    const type = kind === 'window' ? 'window' : 'screen';
    // Names only (a 0x0 picture) is instant, but Electron before 36.7.1
    // crashes on it on Linux with PipeWire (electron/electron#47591, fixed by
    // #47641, not backported to 33). Windows was measured safe and fast; the
    // Mac goes straight to small pictures.
    const namesOnly = !withThumbs && process.platform === 'win32';
    const key = `${type}:${namesOnly ? 0 : 1}`;
    const hit = sourceCache.get(key);
    // A fetch already under way (the background one when the call connected)
    // is shared, not started twice.
    let entry = hit && Date.now() - hit.at < (namesOnly ? SOURCE_CACHE_MS : PICTURE_CACHE_MS) ? hit : null;
    if (!entry) {
      entry = {
        at: Date.now(),
        promise: desktopCapturer.getSources({
          types: [type],
          thumbnailSize: namesOnly ? { width: 0, height: 0 } : { width: 160, height: 90 },
          fetchWindowIcons: false
        })
      };
      sourceCache.set(key, entry);
      entry.promise.then(() => (entry.at = Date.now())).catch(() => sourceCache.delete(key));
    }
    const list = await entry.promise;
    for (const s of list) lastSources.set(s.id, s);
    const own = win.getMediaSourceId();
    return list
      .filter((s) => s.id !== own)
      .map((s) => ({
        id: s.id,
        name: s.name,
        kind: type,
        thumb: !namesOnly && s.thumbnail && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : ''
      }));
  });
  ipcMain.handle('call:pick-source', (event, id) => {
    if (!fromWindow(event)) return false;
    pendingSource = lastSources.get(String(id || '')) || null;
    return Boolean(pendingSource);
  });
  // macOS asks the person once for the microphone and camera; screen
  // recording can only be switched on in System Settings.
  ipcMain.handle('call:media-access', async (event, kind) => {
    if (!fromWindow(event)) return 'denied';
    if (process.platform !== 'darwin') return 'granted';
    if (kind === 'screen') return systemPreferences.getMediaAccessStatus('screen');
    if (kind !== 'microphone' && kind !== 'camera') return 'denied';
    const status = systemPreferences.getMediaAccessStatus(kind);
    if (status === 'not-determined') return (await systemPreferences.askForMediaAccess(kind)) ? 'granted' : 'denied';
    return status;
  });
}

// The call window's own session: media and screen capture for call.html,
// nothing for anything else.
function setupSession() {
  const ses = session.fromPartition(PARTITION);
  const allowed = new Set(['media', 'display-capture', 'speaker-selection']);
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const url = details && details.requestingUrl;
    callback(allowed.has(permission) && isCallPage(contents) && (!url || isCallUrl(url)));
  });
  ses.setPermissionCheckHandler((contents, permission) => allowed.has(permission) && isCallPage(contents));
  ses.setDisplayMediaRequestHandler((req, callback) => {
    const source = pendingSource;
    pendingSource = null;
    const frameUrl = req && req.frame ? req.frame.url : '';
    if (!source || !isCallUrl(frameUrl)) {
      callback({});
      return;
    }
    // No computer sound in this build.
    displayRequests += 1;
    callback({ video: source });
  });
}

// ── Lifecycle ──────────────────────────────────────────────────────────────

function init(opts) {
  try {
    // A laptop woke up mid-call: its network routes are probably stale.
    require('electron').powerMonitor.on('resume', () => {
      if (cur && cur.state === 'active' && win && winReady) win.webContents.send('call:command', { cmd: 'restart-now' });
    });
  } catch {
    // powerMonitor unavailable: the 4 s grace still covers it.
  }
  request = opts.request;
  chatSnapshot = opts.chatSnapshot || chatSnapshot;
  openChatAt = opts.openChatAt || openChatAt;
  refreshConversation = opts.refreshConversation || refreshConversation;
  setupSession();
  registerIpc();
}

function busy() {
  return Boolean(cur && !isOver(cur));
}

// The app is quitting: say goodbye and end the call properly, but never hold
// the quit up for more than a couple of seconds.
async function shutdown() {
  const c = cur;
  if (c && !isOver(c)) {
    if (win && !win.isDestroyed() && winReady) win.webContents.send('call:command', { cmd: 'bye' });
    await Promise.race([hangup(), new Promise((r) => setTimeout(r, 2000))]);
  }
  if (win && !win.isDestroyed()) win.destroy();
}

// ── Dev only ───────────────────────────────────────────────────────────────

function setDevHooks(hooks) {
  if (app.isPackaged) return;
  devHooks = hooks;
}

const dev = {
  current: () => cur,
  window: () => win,
  deviceId: () => deviceId,
  command: (cmd) => {
    if (win && !win.isDestroyed() && winReady) win.webContents.send('call:command', cmd);
  },
  missed: () => [...missedShown],
  displayRequests: () => displayRequests,
  answer,
  hangup,
  start,
  startRoom
};

module.exports = {
  init,
  start,
  startRoom,
  openDeviceTest,
  focus,
  busy,
  shutdown,
  summary,
  onChanged,
  onSync,
  onCallMessage,
  setDevHooks,
  dev,
  deviceId
};
