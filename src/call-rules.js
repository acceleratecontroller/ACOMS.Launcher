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

  // reconnecting: the call window says the connection dropped; set-up
  // messages are flying again, so poll at the set-up rate.
  function pollDelayMs(state, reconnecting = false) {
    if (state === 'active' && reconnecting) return POLL_SETUP_MS;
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
      case 'lost': {
        // A lost call reads like a hangup (as Controller writes it). A room
        // call also says who was in it.
        const who = info.room ? peopleWords(info.people) : '';
        return `${Kind}, ${durationWords(info.durationS)}${who ? ` · ${who}` : ''}`;
      }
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
    // Calls are switched on per person on the server (callsOn below).
    if (person.callsOff === true) {
      return { enabled: false, inCallWithThem: false, reason: `Calls are not switched on for ${name} yet.` };
    }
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

  // Calls are switched on per person by the server: sync's me.callsEnabled.
  // Anything but true (an older Controller, or someone not on the list) and
  // the Launcher shows no call buttons and no device check.
  function callsOn(me) {
    return Boolean(me && me.callsEnabled === true);
  }

  // ── Room calls (2026-12-09) ──────────────────────────────────────────────
  // A call in a room, up to five people. The server's room call carries
  // members: [{ identityId, name, state, session, device, joinedAt }], state
  // one of ringing | joined | left | declined | missed. Each Launcher in the
  // call connects straight to each of the others.

  const ROOM_CALLS_FROM = '1.0.60';

  function roomMember(call, identityId) {
    const list = call && Array.isArray(call.members) ? call.members : [];
    return list.find((m) => m && m.identityId === identityId) || null;
  }

  // Of two people in a room call, the one who joined later makes the offer
  // (they know everyone who is there the moment they join). The same answer
  // on both sides: by when each joined, then by id.
  function offersTo(me, other) {
    if (!me || !other) return false;
    const a = String(me.joinedAt || '');
    const b = String(other.joinedAt || '');
    if (a !== b) return a > b;
    return String(me.identityId) > String(other.identityId);
  }

  // Everyone else who is in the call now, with whether I make the offer.
  function roomPeers(call, meId) {
    const me = roomMember(call, meId);
    if (!me || me.state !== 'joined') return [];
    return call.members
      .filter((m) => m && m.state === 'joined' && m.identityId !== meId)
      .map((m) => ({ identityId: m.identityId, name: m.name || 'Someone', session: m.session, offer: offersTo(me, m) }));
  }

  // People it is still ringing for (first names), for "Calling JD, Sam…".
  function roomRinging(call, meId) {
    const list = call && Array.isArray(call.members) ? call.members : [];
    return list.filter((m) => m && m.state === 'ringing' && m.identityId !== meId).map((m) => firstName(m.name));
  }

  // Where a room call stands for THIS Launcher:
  //   'ended'      the call is over
  //   'ringing'    it is ringing for me
  //   'in'         I am in it on this device
  //   'elsewhere'  I am in it on another of my computers
  //   'out'        it is live and I am not in it (left, declined, missed, or
  //                added to the room later)
  function roomLocalState(call, meId, deviceId) {
    if (!call || call.status !== 'live') return 'ended';
    const me = roomMember(call, meId);
    if (!me) return 'out';
    if (me.state === 'ringing') return 'ringing';
    if (me.state === 'joined') return me.device === deviceId ? 'in' : 'elsewhere';
    return 'out';
  }

  // Of the live room calls sync sent, the one to ring for: the oldest that is
  // ringing for me and that this Launcher has not already dealt with.
  function roomRingToShow(roomCalls, meId, handled) {
    const seen = handled || new Set();
    const list = (Array.isArray(roomCalls) ? roomCalls : []).filter((c) => {
      if (!c || typeof c.id !== 'string' || c.status !== 'live' || seen.has(c.id)) return false;
      const me = roomMember(c, meId);
      return Boolean(me && me.state === 'ringing');
    });
    list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return list[0] || null;
  }

  // The call buttons in a room's header.
  //   live: the room's live call from sync (or null), call: calls.summary().
  // { mode: 'start' | 'join' | 'show' | 'off', enabled, reason, count }
  function roomButtons(conversationId, live, meId, call) {
    const inCall = Boolean(call && call.state && call.state !== 'idle' && call.state !== 'ended');
    const count = live ? live.members.filter((m) => m && m.state === 'joined').length : 0;
    if (inCall && call.conversationId === conversationId && call.room) {
      return { mode: 'show', enabled: true, reason: 'Show the call', count };
    }
    if (inCall) return { mode: live ? 'join' : 'start', enabled: false, reason: 'You are already in a call', count };
    if (live) {
      const max = Number(live.max) || 5;
      const me = roomMember(live, meId);
      const full = count >= max && !(me && me.state === 'joined');
      return full
        ? { mode: 'join', enabled: false, reason: `The call is full (${max} people)`, count }
        : { mode: 'join', enabled: true, reason: '', count };
    }
    return { mode: 'start', enabled: true, reason: '', count: 0 };
  }

  // Room calls need the server to have them and to say I may use them.
  function roomCallsOn(me) {
    return callsOn(me) && me.roomCalls === true;
  }

  // Who was in a room call, for its line: "Dion, JD and Sam".
  function peopleWords(names) {
    const list = (Array.isArray(names) ? names : []).map((n) => firstName(n)).filter(Boolean);
    if (list.length <= 1) return list[0] || '';
    return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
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
      // In a room call each one also says who it is for (to, toSession).
      .map((s) => ({
        ...(typeof s.to === 'string' ? { to: s.to, toSession: Number(s.toSession) || 0 } : {}),
        kind: s.kind,
        payload: s.payload === undefined ? null : s.payload
      }))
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
  // durationS, reconnects, quality? }.
  function endStats({ connectedAt = null, startedAt = null, endedAt = Date.now(), route = null, reconnects = 0, quality = null } = {}) {
    const connected = Number.isFinite(connectedAt);
    const out = {
      connected,
      route: connected && (route === 'direct' || route === 'relay') ? route : null,
      setupMs: connected && Number.isFinite(startedAt) ? Math.max(0, Math.round(connectedAt - startedAt)) : null,
      durationS: connected ? Math.max(0, Math.round((endedAt - connectedAt) / 1000)) : 0,
      reconnects: Math.max(0, Math.round(Number(reconnects) || 0))
    };
    const q = cleanQuality(quality);
    if (q) out.quality = q;
    return out;
  }

  // ── Call quality ─────────────────────────────────────────────────────────
  // Measured every 2 seconds from getStats (call-window.js), summarised into
  // the end record as stats.quality: a flat object of at most 20 keys, each
  // a number or a string of at most 40 characters (what Controller keeps).

  const QUALITY_MAX_KEYS = 20;
  const QUALITY_MAX_STRING = 40;
  const SAMPLE_MS = 2000;
  // Good: RTT under 150 ms, loss under 1 %, jitter under 20 ms. Poor: RTT
  // over 300 ms, loss over 3 % or jitter over 50 ms. Between is fair.
  // (Telnyx's bands; research note 2026-12-04, section 2.4.)
  const GOOD = { rttMs: 150, lossPct: 1, jitterMs: 20 };
  const POOR = { rttMs: 300, lossPct: 3, jitterMs: 50 };

  function cleanQuality(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    let n = 0;
    for (const [k, v] of Object.entries(raw)) {
      if (n >= QUALITY_MAX_KEYS) break;
      if (!/^[A-Za-z0-9_]{1,40}$/.test(k)) continue;
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.round(v * 100) / 100;
      else if (typeof v === 'string' && v) out[k] = v.slice(0, QUALITY_MAX_STRING);
      else continue;
      n += 1;
    }
    return n > 0 ? out : null;
  }

  // 'good' | 'fair' | 'poor' | null (nothing measured yet) for one reading.
  function qualityLevel({ rttMs = null, lossPct = null, jitterMs = null } = {}) {
    const known = [rttMs, lossPct, jitterMs].filter((v) => Number.isFinite(v));
    if (known.length === 0) return null;
    if (rttMs > POOR.rttMs || lossPct > POOR.lossPct || jitterMs > POOR.jitterMs) return 'poor';
    const good =
      (!Number.isFinite(rttMs) || rttMs < GOOD.rttMs) &&
      (!Number.isFinite(lossPct) || lossPct < GOOD.lossPct) &&
      (!Number.isFinite(jitterMs) || jitterMs < GOOD.jitterMs);
    return good ? 'good' : 'fair';
  }

  function avg(list) {
    const v = list.filter((x) => Number.isFinite(x));
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  }

  // The level over the last few samples (about 10 seconds), so one bad
  // reading does not flash a warning.
  function recentLevel(samples, n = 5) {
    const last = (samples || []).slice(-n);
    if (last.length === 0) return null;
    return qualityLevel({
      rttMs: avg(last.map((s) => s.rttMs)),
      lossPct: avg(last.map((s) => s.lossPct)),
      jitterMs: avg(last.map((s) => s.jitterMs))
    });
  }

  // One reading from getStats' reports (an array), against the previous
  // reading's running totals. mids: { audio, camera, screen } the lanes' mids.
  function sampleFromStats(reports, prev, mids) {
    const list = Array.isArray(reports) ? reports : [];
    const byId = new Map(list.map((r) => [r && r.id, r]));
    const p = prev || {};
    const out = { totals: { ...(p.totals || {}) } };
    // The pair in use.
    const transport = list.find((r) => r && r.type === 'transport' && r.selectedCandidatePairId);
    const pair =
      (transport && byId.get(transport.selectedCandidatePairId)) ||
      list.find((r) => r && r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded')));
    if (pair) {
      if (Number.isFinite(pair.currentRoundTripTime)) out.rttMs = pair.currentRoundTripTime * 1000;
      if (Number.isFinite(pair.availableOutgoingBitrate)) out.outKbps = pair.availableOutgoingBitrate / 1000;
      const local = byId.get(pair.localCandidateId);
      if (local && local.candidateType === 'relay') out.relayProtocol = local.relayProtocol || 'udp';
    }
    const codecOf = (r) => {
      const c = r && byId.get(r.codecId);
      return c && c.mimeType ? String(c.mimeType).split('/')[1] : null;
    };
    const byMid = (type, mid) => list.find((r) => r && r.type === type && mid != null && r.mid === mid);
    const m = mids || {};
    // Voice in: loss, jitter, concealment.
    const ain = byMid('inbound-rtp', m.audio) || list.find((r) => r && r.type === 'inbound-rtp' && r.kind === 'audio');
    if (ain) {
      const lost = (ain.packetsLost || 0) - (out.totals.aLost || 0);
      const got = (ain.packetsReceived || 0) - (out.totals.aGot || 0);
      if (lost + got > 0) out.lossPct = Math.max(0, (lost / (lost + got)) * 100);
      out.totals.aLost = ain.packetsLost || 0;
      out.totals.aGot = ain.packetsReceived || 0;
      if (Number.isFinite(ain.jitter)) out.jitterMs = ain.jitter * 1000;
      out.totals.concealed = ain.concealedSamples || 0;
      out.totals.samples = ain.totalSamplesReceived || 0;
      out.audioCodec = codecOf(ain);
    }
    // Video in: freezes (camera and screen together).
    let freezes = 0;
    for (const mid of [m.camera, m.screen]) {
      const vin = byMid('inbound-rtp', mid);
      if (vin) freezes += vin.freezeCount || 0;
    }
    out.totals.freezes = freezes;
    const cin = byMid('inbound-rtp', m.camera);
    const sin = byMid('inbound-rtp', m.screen);
    if (cin) out.videoCodec = codecOf(cin);
    if (sin) out.screenCodec = codecOf(sin);
    // Video out: what is holding my picture back, and the encoder.
    for (const mid of [m.camera, m.screen]) {
      const vout = byMid('outbound-rtp', mid);
      if (!vout) continue;
      if (vout.qualityLimitationReason && vout.qualityLimitationReason !== 'none') out.limitation = vout.qualityLimitationReason;
      if (vout.encoderImplementation) out.encoder = vout.encoderImplementation;
    }
    if (!out.limitation) out.limitation = 'none';
    return out;
  }

  function mostCommon(list) {
    const counts = new Map();
    for (const v of list) if (v) counts.set(v, (counts.get(v) || 0) + 1);
    let best = null;
    for (const [v, n] of counts) if (!best || n > best[1]) best = [v, n];
    return best ? best[0] : null;
  }

  // The summary for the end record (stats.quality).
  function summariseQuality(samples) {
    const list = samples || [];
    if (list.length === 0) return null;
    const last = list[list.length - 1];
    const rtts = list.map((s) => s.rttMs).filter(Number.isFinite);
    const losses = list.map((s) => s.lossPct).filter(Number.isFinite);
    const t = last.totals || {};
    const limited = list.map((s) => s.limitation).filter((v) => v && v !== 'none');
    return cleanQuality({
      samples: list.length,
      rttMsAvg: avg(rtts),
      rttMsMax: rtts.length ? Math.max(...rtts) : null,
      lossPctAvg: avg(losses),
      lossPctMax: losses.length ? Math.max(...losses) : null,
      jitterMsAvg: avg(list.map((s) => s.jitterMs)),
      concealedPct: t.samples ? (t.concealed / t.samples) * 100 : null,
      freezes: t.freezes || 0,
      limitation: mostCommon(limited) || 'none',
      relayProtocol: mostCommon(list.map((s) => s.relayProtocol)),
      audioCodec: mostCommon(list.map((s) => s.audioCodec)),
      videoCodec: mostCommon(list.map((s) => s.videoCodec)),
      screenCodec: mostCommon(list.map((s) => s.screenCodec)),
      encoder: mostCommon(list.map((s) => s.encoder))
    });
  }

  // Plain words for a weak connection, mine first (it is the one I can do
  // something about). Empty when both are fine or not known.
  function weakWords(mine, theirs, otherName) {
    const weak = (l) => l === 'fair' || l === 'poor';
    if (weak(mine)) return mine === 'poor' ? 'Your connection is weak' : 'Your connection is a bit weak';
    if (weak(theirs)) return `${firstName(otherName)}'s connection is ${theirs === 'poor' ? 'weak' : 'a bit weak'}`;
    return '';
  }

  // Bars to show (0 = hidden): good 3 but hidden, fair 2, poor 1.
  function bars(level) {
    if (level === 'fair') return 2;
    if (level === 'poor') return 1;
    return 0;
  }

  // Pause my camera on a weak uplink, keeping the voice: the encoder held
  // back by bandwidth with little room to send, or my connection poor, for
  // several samples running (research 2.7: ~10 s).
  function shouldPauseCamera(samples, n = 5) {
    const last = (samples || []).slice(-n);
    if (last.length < n) return false;
    const starved = last.every((s) => s.limitation === 'bandwidth' && Number.isFinite(s.outKbps) && s.outKbps < 150);
    const poor = last.every((s) => qualityLevel(s) === 'poor');
    return starved || poor;
  }

  // ── Devices ──────────────────────────────────────────────────────────────

  // A Bluetooth headset's microphone puts it into the hands-free profile:
  // mono, phone quality, for listening too.
  function isHandsFree(label) {
    return /hands-?free/i.test(String(label || ''));
  }

  // What "the computer's default" is right now, so a change of default (a
  // headset plugged in) can be followed: Chromium lists it as deviceId
  // "default" with the real device's name and group.
  function defaultKey(devices, kind) {
    const d = (Array.isArray(devices) ? devices : []).find((x) => x && x.kind === kind && x.deviceId === 'default');
    return d ? `${d.groupId || ''}|${d.label || ''}` : '';
  }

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
    SAMPLE_MS,
    cleanQuality,
    qualityLevel,
    recentLevel,
    sampleFromStats,
    summariseQuality,
    weakWords,
    bars,
    shouldPauseCamera,
    isHandsFree,
    defaultKey,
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
    callsOn,
    ROOM_CALLS_FROM,
    roomMember,
    offersTo,
    roomPeers,
    roomRinging,
    roomLocalState,
    roomRingToShow,
    roomButtons,
    roomCallsOn,
    peopleWords,
    batchSignals,
    routeFromStats,
    endStats,
    pickDevice
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.acomsCallRules = api;
})(typeof window !== 'undefined' ? window : this);
