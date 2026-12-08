'use strict';

// ---------------------------------------------------------------------------
// Call autopilot — DEVELOPERS ONLY
// ---------------------------------------------------------------------------
// Drives one side of a call with no hands, so scripts/call-smoke.js can prove
// on one PC that two real Launchers ring, answer, connect, send voice, camera
// and screen to each other, mute, recover from a dropped connection, hang up,
// and leave the "call" line. main.js only loads this when the Launcher runs
// from source (never installed) AND ACOMS_CALL_AUTOTEST is caller or callee.
//
//   ACOMS_CALL_SCENARIO      full | decline | cancel | missed | busy | relay |
//                            relay-down | reconnect | reconnect-callee | quit | devices
//   ACOMS_CALL_AUTOTEST_OUT  where to write the JSON result
//   ACOMS_CALL_SHOTS         a folder for screenshots of the call window
//
// Every step waits on something real (a state, a report from the call window,
// a checkpoint the other Launcher left on the fake Controller), each with a
// time limit — no fixed waits standing in for "it has probably happened", so
// a slower PC is slower, not flaky. The only plain sleeps are a short settle
// before a screenshot so the page has painted.

const { app, ipcMain, BrowserWindow, net } = require('electron');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAINT_MS = 400;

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
  const live = () => state() === 'active' || state() === 'connecting';

  async function waitFor(fn, ms, label) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      try {
        const v = await fn();
        if (v) return v;
      } catch {
        // not yet
      }
      await sleep(150);
    }
    throw new Error(`timed out after ${ms / 1000} s waiting for ${label}`);
  }

  async function report() {
    const before = reportSeq;
    calls.dev.command({ cmd: 'report' });
    await waitFor(() => reportSeq > before, 5000, 'a report from the call window');
    return lastReport;
  }

  // Keep asking the call window until its report passes.
  async function until(pred, ms, label) {
    return waitFor(async () => {
      const r = await report();
      result.lastReport = r; // kept, so a failure shows what the window saw
      return pred(r) ? r : null;
    }, ms, label);
  }

  // Checkpoints between the two Launchers, kept on the fake Controller.
  // Kept by the smoke script's own little server (ACOMS_CALL_MARKS_URL), so
  // this works against the fake and against the real Controller routes.
  const marksUrl = process.env.ACOMS_CALL_MARKS_URL || null;
  async function marksCall(pathName, body) {
    if (!marksUrl) throw new Error('ACOMS_CALL_MARKS_URL is not set');
    const res = await net.fetch(`${marksUrl}${pathName}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  }
  async function mark(name) {
    await marksCall('/mark', { name });
    log(`mark ${name}`);
  }
  async function marked(name, ms) {
    return waitFor(async () => (await marksCall('/marks')).marks.includes(name), ms, `the other Launcher's checkpoint "${name}"`);
  }

  async function shot(name, win) {
    if (!shotsDir) return;
    const w = win || calls.dev.window();
    if (!w || w.isDestroyed()) return;
    await sleep(PAINT_MS);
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

  async function shotAt(name, width, height) {
    const w = calls.dev.window();
    if (!w || w.isDestroyed()) return;
    w.setContentSize(width, height);
    await waitFor(() => {
      const [cw, ch] = w.getContentSize();
      return Math.abs(cw - width) < 4 && Math.abs(ch - height) < 4;
    }, 3000, `the window at ${width}x${height}`);
    await shot(name);
  }

  function chatWindow() {
    return BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().endsWith('/chat.html'));
  }

  // The other Launcher: the one person who can take calls (the busy test's
  // third person has no Launcher).
  const other = () => (snap().people || []).find((p) => p.canCall === true);

  async function ready() {
    await waitFor(() => snap().status === 'ok' && other(), 30000, 'chat sync and the other Launcher');
    openChat();
    chat.selectPerson(other().identityId);
    log(`signed in as ${snap().me.name}; other is ${other().name}`);
  }

  // The "call" line for this call, in the conversation on screen.
  async function callLine(predicate, ms = 15000) {
    const id = cur() && cur().call ? cur().call.id : result.callId;
    let convId = cur() && cur().call ? cur().call.conversationId : null;
    if (convId && (!snap().active || snap().active.conversationId !== convId)) chat.selectConversation(convId);
    return waitFor(
      () => {
        if (!convId) {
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
  }

  async function ended(ms = 60000) {
    await waitFor(() => state() === 'ended' || state() === 'idle', ms, 'the call to end');
    return cur() ? cur().words : '';
  }

  async function windowShown() {
    await waitFor(() => {
      const w = calls.dev.window();
      return w && !w.isDestroyed() && w.isVisible();
    }, 10000, 'the call window');
  }

  // Mute, and wait for the other side to say it saw it; then the same for unmute.
  async function muteRoundTrip(me, them, ms) {
    calls.dev.command({ cmd: 'mute', on: true });
    await until((r) => r.local.muted, 5000, 'muted');
    await marked(`${them}-saw-mute`, ms);
    calls.dev.command({ cmd: 'mute', on: false });
    await until((r) => !r.local.muted, 5000, 'unmuted');
    await marked(`${them}-saw-unmute`, ms);
  }

  // Watch for the other side's mute and unmute, and leave checkpoints.
  async function watchTheirMute(me, ms) {
    await until((r) => r.seen.remoteMuteOn, ms, 'their mute');
    await mark(`${me}-saw-mute`);
    await until((r) => r.seen.remoteMuteOffAfter, ms, 'their unmute');
    await mark(`${me}-saw-unmute`);
  }

  function mediaChecks(r, { screen = false } = {}) {
    const c = r || {};
    const out = {
      connected: c.connected === true,
      remoteAudioLive: Boolean(c.audio && c.audio.trackState === 'live' && c.audio.bytesReceived > 0),
      remoteCameraFrames: Boolean(c.camera && c.camera.framesDecoded > 0)
    };
    if (screen) out.remoteScreenFrames = Boolean(c.screen && c.screen.framesDecoded > 0);
    return out;
  }

  // ── The full call ────────────────────────────────────────────────────────

  async function callerFull() {
    await calls.dev.start(other().identityId, false);
    await waitFor(() => state() === 'outgoing-ringing' && cur().call, 10000, 'ringing out');
    result.callId = cur().call.id;
    await windowShown();
    await shot('ringing-out');
    const t = Date.now();
    await waitFor(() => state() === 'active', 45000, 'connected');
    result.connectMs = Date.now() - t;
    log('connected');
    calls.dev.command({ cmd: 'camera', on: true });
    await until((r) => r.local.camOn, 10000, 'my camera on');
    // A person opens the share picker some seconds into a call, by which
    // time the screens' pictures were fetched in the background. (Not a wait
    // for something to happen: the gap a person leaves, so the picker is
    // measured as it will be used.)
    await sleep(Math.max(0, 8000 - (Date.now() - t - result.connectMs)));
    calls.dev.command({ cmd: 'picker', open: true });
    const pick = await until((r) => r.picker && r.picker.screenPicturesMs, 20000, 'the picker with screen pictures');
    result.picker = pick.picker;
    await shot('picker');
    await until((r) => r.picker && r.picker.windowPicturesMs, 30000, 'the picker with window pictures');
    result.picker = (await report()).picker;
    calls.dev.command({ cmd: 'share-first' });
    await until((r) => r.local.sharing, 10000, 'sharing');
    await until((r) => r.camera.framesDecoded > 0, 20000, 'their camera');
    await muteRoundTrip('caller', 'callee', 20000);
    await watchTheirMute('caller', 30000);
    // Their sound off on my computer, and back on.
    calls.dev.command({ cmd: 'silence', on: true });
    const quiet = await until((x) => x.local.silenced && x.local.theirAudioMuted, 5000, 'their sound off here');
    calls.dev.command({ cmd: 'silence', on: false });
    const loud = await until((x) => !x.local.silenced && !x.local.theirAudioMuted, 5000, 'their sound back on');
    // They minimise their window: I stop sending them pictures; they come
    // back: I start again.
    await marked('callee-hidden', 60000);
    const paused = await until((x) => !x.theyWatch.cam && x.cameraSenderActive === false && x.screenSenderActive === false, 10000, 'my pictures paused for them');
    await mark('caller-paused');
    await marked('callee-back', 20000);
    const resumed = await until((x) => x.theyWatch.cam && x.cameraSenderActive === true && x.screenSenderActive === true, 10000, 'my pictures sent again');
    await mark('caller-resumed');
    await marked('callee-done', 60000);
    // A few seconds of readings for the quality summary.
    await until((x) => x.quality && x.quality.samples >= 3, 20000, 'quality readings');
    const r = await report();
    result.report = r;
    await shot('in-call');
    calls.dev.command({ cmd: 'hangup' });
    result.endWords = await ended(10000);
    const line = await callLine();
    result.callLine = line.payload.call;
    await waitFor(() => chatWindow(), 5000, 'the chat window');
    await shot('chat-after', chatWindow());
    Object.assign(result.checks, mediaChecks(r), {
      route: r.route === 'direct' || r.route === 'relay',
      muteRoundTripSeen: Boolean(r.seen.remoteMuteOn && r.seen.remoteMuteOffAfter),
      theirSoundOffAndOn: Boolean(quiet) && Boolean(loud),
      sharingThroughOwnPicker: Boolean(r.local.sharing) && calls.dev.displayRequests() > 0,
      shareCaptureCapped: Boolean(r.screenCapture && r.screenCapture.width <= r.shareMax.width && r.screenCapture.height <= r.shareMax.height),
      pausedWhileTheyLookedAway: Boolean(paused) && Boolean(resumed),
      fourLanes: r.lanes === 4 && r.soundLane === true,
      protoExchanged: r.remoteProto === 1,
      // RED: agreed in the answer, or cleanly skipped where unsupported.
      // (Whether it is then SENT is reported, not required: see redSent.)
      redNegotiatedOrSkipped: r.redInAnswer === true || ['not supported', 'skipped'].includes(r.red),
      qualityMeasured: Boolean(r.quality && r.quality.samples >= 3 && Number.isFinite(r.quality.rttMsAvg)),
      cleanHangup: result.endWords === 'Call ended',
      callMessage: result.callLine.outcome === 'hangup' && result.callLine.durationS > 0
    });
    result.quality = r.quality;
    result.red = `${r.red}; in the answer: ${r.redInAnswer}; voice sent as ${r.audioOutCodec}`;
    result.screenCapture = r.screenCapture;
  }

  async function calleeFull() {
    await waitFor(() => state() === 'incoming-ringing', 60000, 'the ring');
    result.callId = cur().call.id;
    await windowShown();
    await shot('ringing-in');
    calls.dev.answer(false);
    await waitFor(() => state() === 'active', 45000, 'connected');
    log('connected');
    calls.dev.command({ cmd: 'camera', on: true });
    await until((r) => r.local.camOn, 10000, 'my camera on');
    // The caller opens the share picker and shares first: allow for it.
    await watchTheirMute('callee', 90000);
    await muteRoundTrip('callee', 'caller', 30000);
    const r = await until(
      (x) => x.remoteState.share && x.screen.framesDecoded > 3 && x.camera.framesDecoded > 0 && x.selfTile.inStrip,
      40000,
      'their shared screen on the stage with the cameras in the strip'
    );
    // The layout at a few window sizes: wide (strip beside), narrow (strip
    // below), small; then my own preview hidden.
    await shotAt('in-call-wide', 1100, 640);
    await shotAt('in-call-narrow', 640, 560);
    await shotAt('in-call-small', 460, 420);
    calls.dev.command({ cmd: 'hide-self', on: true });
    await until((x) => !x.selfTile.shown, 5000, 'my preview hidden');
    await shotAt('in-call-self-hidden', 900, 560);
    calls.dev.command({ cmd: 'hide-self', on: false });
    calls.dev.command({ cmd: 'settings', open: true });
    const s = await until((x) => x.deviceCheck.micPeak > 0.02 && x.deviceCheck.camPreviewWidth > 0, 15000, 'the settings checks');
    await shotAt('settings', 760, 620);
    calls.dev.command({ cmd: 'settings', open: false });
    // Look away (minimise) and back.
    calls.dev.window().minimize();
    await until((x) => x.watching === false, 10000, 'the window counted as not watched');
    await mark('callee-hidden');
    await marked('caller-paused', 20000);
    calls.dev.window().restore();
    await until((x) => x.watching === true, 10000, 'the window counted as watched again');
    await mark('callee-back');
    await marked('caller-resumed', 20000);
    const last = await report();
    result.report = { ...r, deviceCheck: s.deviceCheck };
    result.screenFrame = { width: r.screen.width, height: r.screen.height };
    await mark('callee-done');
    result.endWords = await ended(30000);
    const line = await callLine();
    result.callLine = line.payload.call;
    Object.assign(result.checks, mediaChecks(r, { screen: true }), {
      route: r.route === 'direct' || r.route === 'relay',
      remoteShareSeen: Boolean(r.seen.remoteShare),
      camerasBesideTheShare: r.selfTile.inStrip === true,
      // The caller's capture cap (lowered to 1280x720 for this test, as no
      // screen here is bigger than 1920x1080): what arrives is no bigger.
      receivedScreenWithinCap: r.screen.width > 0 && r.screen.width <= 1280 && r.screen.height <= 720,
      fourLanes: last.lanes === 4 && last.soundLane === true,
      protoExchanged: last.remoteProto === 1,
      muteRoundTripSeen: Boolean(r.seen.remoteMuteOn && r.seen.remoteMuteOffAfter),
      settingsChecksWork: s.deviceCheck.micPeak > 0.02 && s.deviceCheck.camPreviewWidth > 0,
      cleanHangup: result.endWords === 'Call ended',
      callMessage: result.callLine.outcome === 'hangup'
    });
  }

  // ── Relay (a local TURN server, relay forced) ────────────────────────────

  async function relayCall({ callerSide }) {
    if (callerSide) {
      await calls.dev.start(other().identityId, true);
      await waitFor(() => state() === 'outgoing-ringing' && cur().call, 10000, 'ringing out');
    } else {
      await waitFor(() => state() === 'incoming-ringing', 60000, 'the ring');
      calls.dev.answer(true);
    }
    result.callId = cur().call.id;
    await waitFor(() => state() === 'active', 45000, 'connected through the relay');
    result.relayFlag = cur().relay; // what create / answer said
    log('connected');
    if (callerSide) {
      calls.dev.command({ cmd: 'share-first' });
      await until((r) => r.local.sharing, 20000, 'sharing');
    }
    const r = await until(
      (x) => x.camera.framesDecoded > 0 && x.audio.bytesReceived > 0 && x.routeLabel === 'Relayed' && (callerSide || x.screen.framesDecoded > 0),
      40000,
      'voice, camera (and screen) through the relay'
    );
    // Media can flow inside a second, before the first quality reading; the
    // end record is checked for quality, so wait for one.
    await until((x) => x.quality && x.quality.samples >= 1, 20000, 'a quality reading');
    await shot('in-call');
    await mark(`${role}-relay-done`);
    await marked(`${callerSide ? 'callee' : 'caller'}-relay-done`, 40000);
    result.report = r;
    if (callerSide) calls.dev.command({ cmd: 'hangup' });
    result.endWords = await ended(20000);
    Object.assign(result.checks, mediaChecks(r, { screen: !callerSide }), {
      serverSaidRelay: result.relayFlag === true,
      routeIsRelay: r.route === 'relay',
      windowShowsRelayed: r.routeLabel === 'Relayed',
      cleanHangup: result.endWords === 'Call ended'
    });
  }

  // The relay cannot be reached and every call is forced through it: no
  // connection, so after the (shortened) give-up the call ends as failed.
  async function relayDown({ callerSide }) {
    if (callerSide) {
      await calls.dev.start(other().identityId, false);
      await waitFor(() => state() === 'outgoing-ringing' && cur().call, 10000, 'ringing out');
    } else {
      await waitFor(() => state() === 'incoming-ringing', 60000, 'the ring');
      calls.dev.answer(false);
    }
    result.callId = cur().call.id;
    await waitFor(() => state() === 'connecting', 20000, 'answered');
    const t = Date.now();
    result.endWords = await ended(60000);
    result.giveUpAfterMs = Date.now() - t;
    await shot('ended');
    result.detail = cur() ? cur().detail : '';
    const line = await callLine();
    result.callLine = line.payload.call;
    Object.assign(result.checks, {
      neverConnected: !(cur() && cur().stats.connectedAt),
      couldNotConnect: result.endWords === 'Could not connect',
      callMessageFailed: result.callLine.outcome === 'failed'
    });
  }

  // ── Reconnect ────────────────────────────────────────────────────────────
  // The smoke test stops the local TURN server for a few seconds once both
  // Launchers have left "media-flowing", then starts a fresh one: every
  // relayed route is gone, so the call has to notice, restart ICE and come
  // back. In "reconnect-callee" the caller does not restart by itself, so it
  // is the callee's "restart" request that brings it back.

  async function reconnect({ callerSide }) {
    if (callerSide) {
      await calls.dev.start(other().identityId, true);
      await waitFor(() => state() === 'outgoing-ringing' && cur().call, 10000, 'ringing out');
    } else {
      await waitFor(() => state() === 'incoming-ringing', 60000, 'the ring');
      calls.dev.answer(true);
    }
    result.callId = cur().call.id;
    await waitFor(() => state() === 'active', 45000, 'connected');
    const before = await until((x) => x.camera.framesDecoded > 10 && x.audio.bytesReceived > 0, 30000, 'media flowing');
    await mark(`${role}-media-flowing`);
    log('media flowing; waiting for the cut');
    const during = await until((x) => x.recon.reconnectingShown, 60000, '"Reconnecting…" on screen');
    log(`reconnecting shown (ice ${during.iceState})`);
    await shot('reconnecting');
    const after = await until(
      (x) => x.recon.recoveries > 0 && (x.iceState === 'connected' || x.iceState === 'completed'),
      60000,
      'the connection back'
    );
    log('recovered');
    const flowing = await until(
      (x) => x.camera.framesDecoded > after.camera.framesDecoded + 20 && x.audio.bytesReceived > after.audio.bytesReceived,
      30000,
      'media flowing again'
    );
    await shot('recovered');
    await mark(`${role}-recovered`);
    await marked(`${callerSide ? 'callee' : 'caller'}-recovered`, 60000);
    result.report = flowing;
    result.before = { camera: before.camera.framesDecoded, audio: before.audio.bytesReceived };
    result.after = { camera: flowing.camera.framesDecoded, audio: flowing.audio.bytesReceived };
    if (callerSide) calls.dev.command({ cmd: 'hangup' });
    result.endWords = await ended(20000);
    const r = flowing;
    Object.assign(result.checks, {
      reconnectingShown: r.recon.reconnectingShown === true,
      recovered: r.recon.recoveries > 0,
      reconnectsCounted: r.reconnects > 0,
      mediaFlowsAgain: r.camera.framesDecoded > after.camera.framesDecoded && r.audio.bytesReceived > after.audio.bytesReceived,
      routeIsRelay: r.route === 'relay',
      cleanHangup: result.endWords === 'Call ended'
    });
    if (scenario === 'reconnect') {
      // The callee was told not to ask, so this restart is the caller's own.
      if (callerSide) result.checks.callerRestartedByItself = r.recon.iceRestartOffers > 0 && r.recon.restartsFromRequest === 0;
      else result.checks.calleeDidNotAsk = r.recon.restartRequestsSent === 0;
    } else if (callerSide) {
      result.checks.callerRestartedOnRequest = r.recon.restartsFromRequest > 0 && r.recon.iceRestartOffers > 0;
    } else {
      result.checks.calleeAskedForRestart = r.recon.restartRequestsSent > 0;
    }
  }

  // ── Quitting the app mid-call ────────────────────────────────────────────

  async function quitMidCall({ callerSide }) {
    if (callerSide) {
      await calls.dev.start(other().identityId, false);
      await waitFor(() => state() === 'outgoing-ringing' && cur().call, 10000, 'ringing out');
    } else {
      await waitFor(() => state() === 'incoming-ringing', 60000, 'the ring');
      calls.dev.answer(false);
    }
    result.callId = cur().call.id;
    await waitFor(() => state() === 'active', 45000, 'connected');
    await until((x) => x.audio.bytesReceived > 0, 20000, 'voice flowing');
    await mark(`${role}-voice`);
    await marked(`${callerSide ? 'callee' : 'caller'}-voice`, 20000);
    if (callerSide) {
      // The person quits the Launcher from the tray: the call must end
      // properly first (the other side told at once, the server given the
      // numbers). The smoke test checks the server afterwards.
      result.checks.connectedBeforeQuit = true;
      result.quitAt = Date.now();
      return 'quit';
    }
    const t = Date.now();
    result.endWords = await ended(30000);
    result.endedAfterMs = Date.now() - t;
    Object.assign(result.checks, {
      // Told by the quitting side's goodbye, well inside one poll's grace.
      toldAtOnce: result.endWords === 'Call ended' && result.endedAfterMs < 5000
    });
    return null;
  }

  // ── Checking devices before any call ─────────────────────────────────────

  async function devices() {
    calls.openDeviceTest();
    await windowShown();
    const r = await until((x) => x.deviceCheck.open && x.deviceCheck.micPeak > 0.02 && x.deviceCheck.camPreviewWidth > 0, 20000, 'the level bar moving and the camera preview');
    await shot('check');
    result.report = r.deviceCheck;
    Object.assign(result.checks, {
      micLevelMoves: r.deviceCheck.micPeak > 0.02,
      cameraPreview: r.deviceCheck.camPreviewWidth > 0,
      noCallNeeded: state() === 'idle'
    });
    calls.dev.window().close();
    await waitFor(() => !calls.dev.window(), 5000, 'the check window to close');
  }

  // ── Short ones ───────────────────────────────────────────────────────────

  async function callerSimple(expectWords, expectOutcome, { cancelAfterMs = null } = {}) {
    await calls.dev.start(other().identityId, scenario === 'decline');
    await waitFor(() => (state() === 'outgoing-ringing' && cur().call) || state() === 'ended', 10000, 'ringing out');
    if (cur() && cur().call) result.callId = cur().call.id;
    if (cancelAfterMs !== null) {
      await marked('callee-ringing', 20000);
      calls.dev.hangup();
    }
    result.endWords = await ended(70000);
    if (scenario === 'busy' || scenario === 'decline') {
      await windowShown().catch(() => {});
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
    await mark('callee-ringing');
    if (decline) {
      await windowShown();
      calls.dev.hangup();
    }
    result.endWords = await ended(70000);
    const line = await callLine((m) => m.payload.call.id === callId);
    result.callLine = line.payload.call;
    Object.assign(result.checks, { ringStopped: true, callMessage: result.callLine.outcome === expectOutcome });
    if (!decline) {
      result.checks.missedCallCard = Boolean(await waitFor(() => calls.dev.missed().includes(callId), 10000, 'the missed call card'));
    }
  }

  async function calleeBusy() {
    const line = await waitFor(() => {
      const conv = (snap().conversations || []).find((c) => (c.with || []).some((p) => p.identityId === other().identityId));
      if (conv && (!snap().active || snap().active.conversationId !== conv.id)) chat.selectConversation(conv.id);
      return (snap().activeMessages || []).find((m) => m.kind === 'call' && m.payload && m.payload.call.outcome === 'busy');
    }, 40000, 'the busy line');
    result.callLine = line.payload.call;
    const card = await waitFor(() => calls.dev.missed().includes(line.payload.call.id), 15000, 'the missed call card');
    Object.assign(result.checks, {
      neverRang: state() === 'idle',
      callMessage: true,
      missedCallCard: Boolean(card)
    });
  }

  async function run() {
    await ready();
    const caller = role === 'caller';
    switch (scenario) {
      case 'full':
        return caller ? callerFull() : calleeFull();
      case 'decline':
        return caller ? callerSimple(/declined/, 'declined') : calleeSimple('declined', { decline: true });
      case 'cancel':
        return caller ? callerSimple(/cancelled/i, 'cancelled', { cancelAfterMs: 0 }) : calleeSimple('cancelled');
      case 'missed':
        return caller ? callerSimple(/No answer/, 'missed') : calleeSimple('missed');
      case 'busy':
        return caller ? callerSimple(/on another call/, 'busy') : calleeBusy();
      case 'relay':
        return relayCall({ callerSide: caller });
      case 'relay-down':
        return relayDown({ callerSide: caller });
      case 'reconnect':
      case 'reconnect-callee':
        return reconnect({ callerSide: caller });
      case 'quit':
        return quitMidCall({ callerSide: caller });
      case 'devices':
        return devices();
      default:
        throw new Error(`unknown scenario ${scenario}`);
    }
  }

  let finished = false;
  function finish(after) {
    if (finished) return;
    finished = true;
    const values = Object.values(result.checks);
    result.ok = result.errors.length === 0 && values.length > 0 && values.every((v) => v === true);
    result.seconds = Math.round((Date.now() - t0) / 100) / 10;
    if (outFile) {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
    }
    // "quit" quits straight away, mid-call, as a person would from the tray;
    // everything else after a moment.
    setTimeout(() => app.quit(), after === 'quit' ? 0 : 300);
  }

  const deadline = setTimeout(() => {
    result.errors.push('the autopilot ran out of time (240 s)');
    finish();
  }, 240 * 1000);
  run()
    .then((after) => {
      clearTimeout(deadline);
      finish(after);
    })
    .catch(async (err) => {
      clearTimeout(deadline);
      result.errors.push(String((err && err.stack) || err));
      // What the call window looked like when it went wrong.
      try {
        const r = result.lastReport ? null : await Promise.race([report(), sleep(3000)]);
        if (r) result.lastReport = r;
      } catch {
        // no window
      }
      finish();
    });
}

module.exports = { start };
