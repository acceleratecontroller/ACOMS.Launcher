'use strict';

// ---------------------------------------------------------------------------
// Call autopilot — DEVELOPERS ONLY
// ---------------------------------------------------------------------------
// Drives one side of a call with no hands, so scripts/call-smoke.js can prove
// on one PC that two real Launchers ring, answer, connect, send voice, camera
// and screen to each other, mute, hang up, and leave the "call" line. main.js
// only loads this when the Launcher runs from source (never installed) AND
// ACOMS_CALL_AUTOTEST is caller or callee.
//
//   ACOMS_CALL_SCENARIO    full | decline | cancel | missed | busy
//   ACOMS_CALL_AUTOTEST_OUT  where to write the JSON result
//   ACOMS_CALL_SHOTS       a folder for screenshots of the call window
//
// Each side writes { ok, checks, ... } and quits.

const { app, ipcMain, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function start({ role, chat, calls, openChat }) {
  if (app.isPackaged) return;
  const scenario = process.env.ACOMS_CALL_SCENARIO || 'full';
  const outFile = process.env.ACOMS_CALL_AUTOTEST_OUT || null;
  const shotsDir = process.env.ACOMS_CALL_SHOTS || null;
  const result = { role, scenario, ok: false, checks: {}, notes: [], errors: [], shots: [] };
  const t0 = Date.now();
  const log = (line) => result.notes.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${line}`);
  calls.setDevHooks({ role });

  let lastReport = null;
  let reportSeq = 0;
  ipcMain.on('call:autotest-report', (_event, report) => {
    lastReport = report;
    reportSeq += 1;
  });

  const snap = () => chat.snapshot();
  const cur = () => calls.dev.current();
  const state = () => (cur() ? cur().state : 'idle');

  async function waitFor(fn, ms, label) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      try {
        const v = fn();
        if (v) return v;
      } catch {
        // not yet
      }
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  async function report() {
    const before = reportSeq;
    calls.dev.command({ cmd: 'report' });
    await waitFor(() => reportSeq > before, 5000, 'a report from the call window');
    return lastReport;
  }

  async function shot(name, win) {
    if (!shotsDir) return;
    const w = win || calls.dev.window();
    if (!w || w.isDestroyed()) return;
    try {
      const img = await w.webContents.capturePage();
      fs.mkdirSync(shotsDir, { recursive: true });
      const file = path.join(shotsDir, `${scenario}-${role}-${name}.png`);
      fs.writeFileSync(file, img.toPNG());
      result.shots.push(file);
    } catch (err) {
      result.errors.push(`screenshot ${name}: ${err.message}`);
    }
  }

  function chatWindow() {
    return BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().endsWith('/chat.html'));
  }

  // The other Launcher: the one person who can take calls (the busy test's
  // third person has no Launcher).
  const other = () => (snap().people || []).find((p) => p.canCall === true);

  async function ready() {
    await waitFor(() => snap().status === 'ok' && other() && other().canCall === true, 30000, 'chat sync and the other Launcher');
    openChat();
    chat.selectPerson(other().identityId);
    log(`signed in as ${snap().me.name}; other is ${other().name}`);
  }

  // The "call" line for this call, in the conversation on screen.
  async function callLine(predicate, ms = 15000) {
    const id = cur() && cur().call ? cur().call.id : null;
    let convId = cur() && cur().call ? cur().call.conversationId : null;
    if (convId && (!snap().active || snap().active.conversationId !== convId)) chat.selectConversation(convId);
    const m = await waitFor(
      () => {
        if (!convId) {
          // No call was made (busy): the conversation the line went into.
          const conv = (snap().conversations || []).find((c) => (c.with || []).some((p) => p.identityId === other().identityId));
          if (conv) {
            convId = conv.id;
            chat.selectConversation(conv.id);
          }
        }
        return (snap().activeMessages || []).find(
          (x) => x.kind === 'call' && x.payload && x.payload.call && (predicate ? predicate(x) : x.payload.call.id === id)
        );
      },
      ms,
      'the call line in the conversation'
    );
    return m;
  }

  async function ended(ms = 60000) {
    await waitFor(() => state() === 'ended' || state() === 'idle', ms, 'the call to end');
    return cur() ? cur().words : '';
  }

  // ── Scenarios ────────────────────────────────────────────────────────────

  async function callerFull() {
    await calls.dev.start(other().identityId, false);
    await waitFor(() => state() === 'outgoing-ringing' && cur().call, 10000, 'ringing out');
    const callId = cur().call.id;
    result.callId = callId;
    await sleep(900);
    await shot('ringing-out');
    const t = Date.now();
    await waitFor(() => state() === 'active', 45000, 'connected');
    result.connectMs = Date.now() - t;
    log('connected');
    await sleep(1000);
    calls.dev.command({ cmd: 'camera', on: true });
    await sleep(2000);
    calls.dev.command({ cmd: 'picker', open: true });
    await sleep(4500); // this PC takes about 3 s to picture its screens
    await shot('picker');
    calls.dev.command({ cmd: 'share-first' });
    await sleep(2500);
    calls.dev.command({ cmd: 'mute', on: true });
    await sleep(1500);
    calls.dev.command({ cmd: 'mute', on: false });
    let r = null;
    const until = Date.now() + 25000;
    while (Date.now() < until) {
      r = await report();
      if (r.camera && r.camera.framesDecoded > 0 && r.seen.remoteMuteOffAfter) break;
      await sleep(800);
    }
    await sleep(3000); // the other side sees my screen for a while
    await shot('in-call');
    r = await report();
    result.report = r;
    await sleep(2500); // the other side takes its last look
    calls.dev.command({ cmd: 'hangup' });
    result.endWords = await ended(10000);
    const line = await callLine();
    result.callLine = line.payload.call;
    await sleep(1200);
    await shot('chat-after', chatWindow());
    const c = result.report || {};
    Object.assign(result.checks, {
      connected: c.connected === true,
      route: c.route === 'direct' || c.route === 'relay',
      remoteAudioLive: Boolean(c.audio && c.audio.trackState === 'live' && c.audio.bytesReceived > 0),
      remoteCameraFrames: Boolean(c.camera && c.camera.framesDecoded > 0),
      muteRoundTripSeen: Boolean(c.seen && c.seen.remoteMuteOn && c.seen.remoteMuteOffAfter),
      sharingThroughOwnPicker: Boolean(c.local && c.local.sharing) && calls.dev.displayRequests() > 0,
      cleanHangup: result.endWords === 'Call ended',
      callMessage: result.callLine.outcome === 'hangup' && result.callLine.durationS > 0
    });
  }

  async function calleeFull() {
    await waitFor(() => state() === 'incoming-ringing', 60000, 'the ring');
    result.callId = cur().call.id;
    await sleep(1200);
    await shot('ringing-in');
    calls.dev.answer(false);
    await waitFor(() => state() === 'active', 45000, 'connected');
    log('connected');
    await sleep(1000);
    calls.dev.command({ cmd: 'camera', on: true });
    await sleep(3000);
    calls.dev.command({ cmd: 'mute', on: true });
    await sleep(1500);
    calls.dev.command({ cmd: 'mute', on: false });
    await sleep(500);
    calls.dev.command({ cmd: 'settings', open: true });
    await sleep(1500);
    await shot('settings');
    calls.dev.command({ cmd: 'settings', open: false });
    let best = null;
    let shotTaken = false;
    while (state() === 'active' || state() === 'connecting') {
      let r = null;
      try {
        r = await report();
      } catch {
        break; // the window is closing
      }
      if (!best) best = r;
      else {
        best = {
          ...r,
          audio: r.audio && r.audio.bytesReceived >= (best.audio ? best.audio.bytesReceived : 0) ? r.audio : best.audio,
          camera: r.camera && r.camera.framesDecoded >= (best.camera ? best.camera.framesDecoded : 0) ? r.camera : best.camera,
          screen: r.screen && r.screen.framesDecoded >= (best.screen ? best.screen.framesDecoded : 0) ? r.screen : best.screen,
          seen: {
            remoteMuteOn: best.seen.remoteMuteOn || r.seen.remoteMuteOn,
            remoteMuteOffAfter: best.seen.remoteMuteOffAfter || r.seen.remoteMuteOffAfter,
            remoteCam: best.seen.remoteCam || r.seen.remoteCam,
            remoteShare: best.seen.remoteShare || r.seen.remoteShare
          }
        };
      }
      if (!shotTaken && r.screen && r.screen.framesDecoded > 3 && r.camera && r.camera.framesDecoded > 0) {
        shotTaken = true;
        await sleep(500);
        await shot('in-call');
      }
      await sleep(1000);
    }
    result.report = best;
    result.endWords = await ended(15000);
    const line = await callLine();
    result.callLine = line.payload.call;
    const c = best || {};
    Object.assign(result.checks, {
      connected: c.connected === true,
      route: c.route === 'direct' || c.route === 'relay',
      remoteAudioLive: Boolean(c.audio && c.audio.trackState === 'live' && c.audio.bytesReceived > 0),
      remoteCameraFrames: Boolean(c.camera && c.camera.framesDecoded > 0),
      remoteScreenFrames: Boolean(c.screen && c.screen.framesDecoded > 0),
      remoteShareSeen: Boolean(c.seen && c.seen.remoteShare),
      muteRoundTripSeen: Boolean(c.seen && c.seen.remoteMuteOn && c.seen.remoteMuteOffAfter),
      cleanHangup: result.endWords === 'Call ended',
      callMessage: result.callLine.outcome === 'hangup'
    });
  }

  async function callerSimple(expectWords, expectOutcome, { cancelAfterMs = null } = {}) {
    await calls.dev.start(other().identityId, scenario === 'decline');
    await waitFor(() => (state() === 'outgoing-ringing' && cur().call) || state() === 'ended', 10000, 'ringing out');
    if (cancelAfterMs !== null) {
      await sleep(cancelAfterMs);
      calls.dev.hangup();
    }
    result.endWords = await ended(70000);
    if (scenario === 'busy' || scenario === 'decline') {
      await sleep(1000); // the window has drawn its ended screen
      await shot('ended');
    }
    const line = await callLine((m) => m.payload.call.outcome === expectOutcome);
    result.callLine = line.payload.call;
    Object.assign(result.checks, {
      endWords: expectWords.test(result.endWords),
      callMessage: result.callLine.outcome === expectOutcome
    });
  }

  async function calleeSimple(expectOutcome, { decline = false } = {}) {
    await waitFor(() => state() === 'incoming-ringing', 60000, 'the ring');
    const callId = cur().call.id;
    result.callId = callId;
    if (decline) {
      await sleep(1500);
      calls.dev.hangup();
    }
    result.endWords = await ended(70000);
    const line = await callLine((m) => m.payload.call.id === callId);
    result.callLine = line.payload.call;
    Object.assign(result.checks, { ringStopped: true, callMessage: result.callLine.outcome === expectOutcome });
    if (!decline) {
      await sleep(500);
      result.checks.missedCallCard = calls.dev.missed().includes(callId);
    }
  }

  async function calleeBusy() {
    // Never rings (the fake has this person in another call); the missed
    // call line arrives and pops up a "Missed call" card.
    const line = await waitFor(() => {
      const conv = (snap().conversations || []).find((c) => (c.with || []).some((p) => p.identityId === other().identityId));
      if (conv && (!snap().active || snap().active.conversationId !== conv.id)) chat.selectConversation(conv.id);
      return (snap().activeMessages || []).find((m) => m.kind === 'call' && m.payload && m.payload.call.outcome === 'busy');
    }, 40000, 'the busy line');
    result.callLine = line.payload.call;
    await sleep(6000); // a sync or two for the card
    Object.assign(result.checks, {
      neverRang: state() === 'idle',
      callMessage: true,
      missedCallCard: calls.dev.missed().includes(line.payload.call.id)
    });
  }

  async function run() {
    await ready();
    if (role === 'caller') {
      if (scenario === 'full') await callerFull();
      else if (scenario === 'decline') await callerSimple(/declined/, 'declined');
      else if (scenario === 'cancel') await callerSimple(/cancelled/i, 'cancelled', { cancelAfterMs: 3000 });
      else if (scenario === 'missed') await callerSimple(/No answer/, 'missed');
      else if (scenario === 'busy') await callerSimple(/on another call/, 'busy');
    } else {
      if (scenario === 'full') await calleeFull();
      else if (scenario === 'decline') await calleeSimple('declined', { decline: true });
      else if (scenario === 'cancel') await calleeSimple('cancelled');
      else if (scenario === 'missed') await calleeSimple('missed');
      else if (scenario === 'busy') await calleeBusy();
    }
  }

  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    const values = Object.values(result.checks);
    result.ok = result.errors.length === 0 && values.length > 0 && values.every((v) => v === true);
    result.seconds = Math.round((Date.now() - t0) / 100) / 10;
    if (outFile) {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
    }
    setTimeout(() => app.quit(), 300);
  }

  const deadline = setTimeout(() => {
    result.errors.push('the autopilot ran out of time (150 s)');
    finish();
  }, 150 * 1000);
  run()
    .catch((err) => result.errors.push(String((err && err.stack) || err)))
    .finally(() => {
      clearTimeout(deadline);
      finish();
    });
}

module.exports = { start };
