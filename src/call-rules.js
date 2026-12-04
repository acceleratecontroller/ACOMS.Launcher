'use strict';

// ---------------------------------------------------------------------------
// Call rules
// ---------------------------------------------------------------------------
// The decisions a call makes, kept free of Electron so they can be unit-tested,
// and loaded both by the main process (calls.js, through require) and by the
// call window (call.html, as window.acomsCallRules) — the same trick as
// chat-links.js.
//
// The contract with ACOMS.Controller is in the master brain:
// design/2026-12-04-launcher-chat-calls.md. In short: Controller carries the
// ringing and the set-up messages; the voice, camera and screen go straight
// between the two Launchers (or through Cloudflare's relay when a network
// will not let them meet).

(function (root) {
  // How often the call is polled. Fast while a call is being set up, because
  // every offer, answer and network address goes through it; slower once the
  // two Launchers are talking directly and the poll is only a heartbeat.
  const POLL_SETUP_MS = 500;
  const POLL_ACTIVE_MS = 1500;
  // A ring on my screen is checked about once a second, so a cancelled call
  // stops ringing promptly (sync alone is every 5 seconds).
  const POLL_RINGING_IN_MS = 1000;
  // Outgoing set-up messages are gathered for this long and sent together.
  const SIGNAL_BATCH_MS = 250;
  const SIGNAL_BATCH_MAX = 50; // the server's limit per request
  const SIGNAL_MAX_BYTES = 64 * 1024; // and per signal payload, as JSON in UTF-8 bytes
  // The server returns at most this many signals per poll; a full poll means
  // poll again at once.
  const POLL_MAX_SIGNALS = 200;
  // Never connected within this long of answering: give up as "failed".
  const CONNECT_TIMEOUT_MS = 30 * 1000;
  // Disconnected for this long: try a fresh set of network routes.
  const DISCONNECT_GRACE_MS = 4 * 1000;
  // Could not recover within this long: give up as "failed".
  const RECOVER_TIMEOUT_MS = 30 * 1000;
  // How long the "Call ended" screen stays before the window closes.
  const ENDED_SHOW_MS = 3500;

  const STATES = ['idle', 'outgoing-ringing', 'incoming-ringing', 'connecting', 'active', 'ended'];

  function pollDelayMs(state) {
    if (state === 'active') return POLL_ACTIVE_MS;
    if (state === 'incoming-ringing') return POLL_RINGING_IN_MS;
    return POLL_SETUP_MS;
  }

  // Where a call the server sent stands for THIS Launcher.
  //   ringing, I am the caller           -> 'outgoing-ringing'
  //   ringing, I am the person called    -> 'incoming-ringing'
  //   active, on this device             -> 'connecting' (the window says when
  //                                         it is really connected)
  //   active, answered on another device -> 'elsewhere'
  //   ended                              -> 'ended'
  function localStateFor(call, meId, deviceId) {
    if (!call || !meId) return 'idle';
    if (call.status === 'ended') return 'ended';
    const iAmCaller = call.from && call.from.identityId === meId;
    if (call.status === 'ringing') return iAmCaller ? 'outgoing-ringing' : 'incoming-ringing';
    if (call.status === 'active') {
      const mine = iAmCaller ? call.callerDevice === deviceId : call.calleeDevice === deviceId;
      return mine ? 'connecting' : 'elsewhere';
    }
    return 'idle';
  }

  // The other person on a call, from my side.
  function otherParty(call, meId) {
    if (!call) return null;
    return call.from && call.from.identityId === meId ? call.to : call.from;
  }

  // Of the calls sync says are ringing for me, the one to show: the oldest
  // that this Launcher has not already dealt with.
  function ringToShow(calls, meId, handled) {
    const seen = handled || new Set();
    const list = (Array.isArray(calls) ? calls : []).filter(
      (c) =>
        c &&
        typeof c.id === 'string' &&
        c.status === 'ringing' &&
        c.to &&
        c.to.identityId === meId &&
        !seen.has(c.id)
    );
    list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return list[0] || null;
  }

  function firstName(name) {
    const n = String(name || '').trim();
    return n ? n.split(/\s+/)[0] : 'They';
  }

  // Plain words for why a call ended, from my side.
  function endWords(call, meId) {
    if (!call) return 'Call ended';
    const iAmCaller = call.from && call.from.identityId === meId;
    const other = otherParty(call, meId);
    const who = firstName(other && other.name);
    switch (call.endReason) {
      case 'declined':
        return iAmCaller ? `${who} declined the call` : 'You declined the call';
      case 'missed':
        return iAmCaller ? `No answer from ${who}` : `Missed call from ${who}`;
      case 'cancelled':
        return iAmCaller ? 'Call cancelled' : `Missed call from ${who}`;
      case 'busy':
        return iAmCaller ? `${who} is on another call` : `Missed call from ${who}`;
      case 'failed':
        return 'Could not connect';
      case 'lost':
        return 'The connection was lost';
      case 'hangup':
      default:
        return 'Call ended';
    }
  }

  // "Could not connect" needs to be something a person can report, so the
  // ended screen says a little more for it.
  function endDetail(call) {
    if (!call) return '';
    if (call.endReason === 'failed') {
      return 'The two computers could not reach each other on these networks. Please report it: this is the case the call relay fixes.';
    }
    if (call.endReason === 'lost') return 'The network dropped for too long to carry on.';
    return '';
  }

  // The same words Controller writes in the call line's body: "under a
  // minute", "12 min" (minutes floored), "1 h 5 min", "2 h".
  function durationWords(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    if (s < 60) return 'under a minute';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    const rest = m % 60;
    return rest ? `${h} h ${rest} min` : `${h} h`;
  }

  // The running clock in the call window: 0:07, 12:34, 1:02:03.
  function clock(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }

  function initials(name) {
    const parts = String(name || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (parts.length === 0) return '?';
    const first = parts[0].charAt(0);
    const last = parts.length > 1 ? parts[parts.length - 1].charAt(0) : '';
    return (first + last).toUpperCase();
  }

  // ── The call line in a conversation ──────────────────────────────────────
  // The server writes one message of kind "call" when a call ends, sent as
  // from the caller, with payload.call = { id, video, outcome, durationS }.
  // outcome is the call's endReason.

  const MISSED_OUTCOMES = ['missed', 'cancelled', 'busy'];

  function callInfo(message) {
    const c = message && message.payload && message.payload.call;
    return c && typeof c === 'object' ? c : null;
  }

  // A call I did not pick up, from someone else: this is the only call line
  // that pops up, and the only one with "Call back".
  function isMissedFor(message, meId) {
    if (!message || message.kind !== 'call') return false;
    const info = callInfo(message);
    if (!info) return false;
    return Boolean(meId) && message.senderId !== meId && MISSED_OUTCOMES.includes(info.outcome);
  }

  // What the line says: the same words Controller writes in the body, except
  // that a call someone else rang and I did not pick up (missed, cancelled
  // while ringing, or I was busy) always reads "Missed … call" to me, with
  // Call back. The server's body is the fallback (outcomes this build does not
  // know, or no payload).
  function callLineText(message, meId) {
    const info = callInfo(message);
    if (!info) return (message && message.body) || 'Call';
    const what = info.video ? 'video' : 'voice';
    const Kind = info.video ? 'Video call' : 'Voice call';
    switch (info.outcome) {
      case 'hangup':
      case 'lost': // a lost call reads like a hangup (as Controller writes it)
        return `${Kind}, ${durationWords(info.durationS)}`;
      case 'declined':
        return 'Call declined';
      case 'cancelled':
        return isMissedFor(message, meId) ? `Missed ${what} call` : 'Call cancelled';
      case 'missed':
      case 'busy':
        return `Missed ${what} call`;
      case 'failed':
        return 'Call failed to connect';
      default:
        return (message && message.body) || Kind;
    }
  }

  // ── Who can be called ────────────────────────────────────────────────────

  const CALLS_FROM = '1.0.57';

  function olderThan(version, than) {
    const a = String(version || '').split('.').map((n) => parseInt(n, 10) || 0);
    const b = than.split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0);
    }
    return false;
  }

  // The voice and video buttons in a conversation's header.
  //   person: the other person (sync's people entry), call: calls.summary().
  // canCall is true while their Launcher has said "calls" in the last 90
  // seconds. Without it: someone online, or known to be on an older Launcher,
  // cannot take calls; someone simply offline can still be rung (it rings out
  // and leaves them a missed call).
  function callButtons(person, call) {
    const name = firstName(person && person.name);
    const inCall = Boolean(call && call.state && call.state !== 'idle' && call.state !== 'ended');
    if (inCall && person && call.withId === person.identityId) {
      return { enabled: true, inCallWithThem: true, reason: 'Show the call' };
    }
    if (inCall) return { enabled: false, inCallWithThem: false, reason: 'You are already in a call' };
    if (!person) return { enabled: false, inCallWithThem: false, reason: 'Pick someone to call' };
    const old = {
      enabled: false,
      inCallWithThem: false,
      reason: `${name}'s Launcher cannot take calls yet. They need version ${CALLS_FROM} or later.`
    };
    if (person.canCall === true) return { enabled: true, inCallWithThem: false, reason: '' };
    if (person.appVersion && olderThan(person.appVersion, CALLS_FROM)) return old;
    if (person.online) return old;
    return { enabled: true, inCallWithThem: false, reason: '' };
  }

  // ── Signals ──────────────────────────────────────────────────────────────

  function utf8Bytes(text) {
    return new TextEncoder().encode(text).length;
  }

  // Outgoing signals in server-sized batches; anything over the size limit is
  // dropped here rather than failing the whole batch.
  function batchSignals(queue) {
    const ok = (Array.isArray(queue) ? queue : [])
      .filter((s) => s && ['offer', 'answer', 'candidate', 'restart'].includes(s.kind))
      // The server refuses a missing payload; null is fine.
      .map((s) => ({ kind: s.kind, payload: s.payload === undefined ? null : s.payload }))
      .filter((s) => {
        try {
          return utf8Bytes(JSON.stringify(s.payload)) <= SIGNAL_MAX_BYTES;
        } catch {
          return false;
        }
      });
    const batches = [];
    for (let i = 0; i < ok.length; i += SIGNAL_BATCH_MAX) batches.push(ok.slice(i, i + SIGNAL_BATCH_MAX));
    return batches;
  }

  // ── Stats ────────────────────────────────────────────────────────────────

  // From RTCPeerConnection.getStats(): "relay" when the pair in use goes
  // through the relay server (TURN) on either end, "direct" when it does not,
  // null when there is no pair in use yet. `reports` is an array of stats
  // objects (the values of the RTCStatsReport map).
  function routeFromStats(reports) {
    const list = Array.isArray(reports) ? reports : [];
    const byId = new Map(list.map((r) => [r && r.id, r]));
    let pair = null;
    const transport = list.find((r) => r && r.type === 'transport' && r.selectedCandidatePairId);
    if (transport) pair = byId.get(transport.selectedCandidatePairId) || null;
    if (!pair) {
      pair =
        list.find((r) => r && r.type === 'candidate-pair' && r.selected) ||
        list.find((r) => r && r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') ||
        null;
    }
    if (!pair) return null;
    const local = byId.get(pair.localCandidateId);
    const remote = byId.get(pair.remoteCandidateId);
    if (!local) return null;
    if (local.candidateType === 'relay' || (remote && remote.candidateType === 'relay')) return 'relay';
    return 'direct';
  }

  // What goes to the server with "end": { connected, route, setupMs,
  // durationS, reconnects }.
  function endStats({ connectedAt = null, startedAt = null, endedAt = Date.now(), route = null, reconnects = 0 } = {}) {
    const connected = Number.isFinite(connectedAt);
    return {
      connected,
      route: connected && (route === 'direct' || route === 'relay') ? route : null,
      setupMs: connected && Number.isFinite(startedAt) ? Math.max(0, Math.round(connectedAt - startedAt)) : null,
      durationS: connected ? Math.max(0, Math.round((endedAt - connectedAt) / 1000)) : 0,
      reconnects: Math.max(0, Math.round(Number(reconnects) || 0))
    };
  }

  // ── Devices ──────────────────────────────────────────────────────────────

  // The device to use, from what is plugged in now and what the person chose
  // last time ({ id, label }): the same id, else the same name (ids can change
  // between runs), else the computer's default ('' = let the OS choose).
  function pickDevice(devices, kind, saved) {
    const list = (Array.isArray(devices) ? devices : []).filter((d) => d && d.kind === kind);
    if (!saved || (!saved.id && !saved.label)) return { id: '', fellBack: false };
    const byId = saved.id && list.find((d) => d.deviceId === saved.id);
    if (byId) return { id: byId.deviceId, fellBack: false };
    const byLabel = saved.label && list.find((d) => d.label === saved.label);
    if (byLabel) return { id: byLabel.deviceId, fellBack: false };
    return { id: '', fellBack: true };
  }

  const api = {
    POLL_SETUP_MS,
    POLL_ACTIVE_MS,
    POLL_RINGING_IN_MS,
    SIGNAL_BATCH_MS,
    SIGNAL_BATCH_MAX,
    SIGNAL_MAX_BYTES,
    POLL_MAX_SIGNALS,
    CALLS_FROM,
    CONNECT_TIMEOUT_MS,
    DISCONNECT_GRACE_MS,
    RECOVER_TIMEOUT_MS,
    ENDED_SHOW_MS,
    STATES,
    MISSED_OUTCOMES,
    pollDelayMs,
    localStateFor,
    otherParty,
    ringToShow,
    firstName,
    endWords,
    endDetail,
    durationWords,
    clock,
    initials,
    callInfo,
    isMissedFor,
    callLineText,
    callButtons,
    batchSignals,
    routeFromStats,
    endStats,
    pickDevice
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.acomsCallRules = api;
})(typeof window !== 'undefined' ? window : this);
