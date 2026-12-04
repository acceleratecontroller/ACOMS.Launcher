'use strict';

// ---------------------------------------------------------------------------
// The call window
// ---------------------------------------------------------------------------
// Owns the WebRTC connection; the main process (calls.js) owns the call's
// state and every word with the server, and tells this page what to show.
//
// One connection, three FIXED lanes made by the caller in this order: voice,
// camera, screen (plus one data channel). Turning the camera or a screen share
// on or off swaps what is in its lane (replaceTrack), so nothing is
// renegotiated mid-call. Mute, camera and share state, and an instant "bye",
// go over the data channel so the other screen changes at once.
//
// Only the caller ever makes an offer: the first once the call is answered,
// and a fresh one (an ICE restart) when the connection drops. The callee asks
// for one with a "restart" signal.
//
// Everything a person sees is put on the page with textContent.

const Call = window.acomsCall;
const R = window.acomsCallRules;
const $ = (id) => document.getElementById(id);

let view = null; // the state from the main process
let pc = null;
let dc = null;
let lanes = null; // { audio, camera, screen } RTCRtpTransceivers
let micTrack = null;
let camTrack = null;
let screenTrack = null;
let muted = false;
let camOn = false;
let camWanted = false;
let sharing = false;
let noMic = false;
let remote = { mute: false, cam: false, share: false };
let peerStarted = false;
let connectedOnce = false;
let torndown = false;
let signalChain = Promise.resolve();
let pendingCandidates = [];
let reconnects = 0;
let lastRestartAt = 0;
let route = null;
let devices = [];
let speakerId = '';
const timers = { connect: null, disconnect: null, recover: null, stats: null, clock: null, ask: null, note: null };

// What the dev autopilot reports (call-autotest.js). Nothing reads it in a
// packaged build.
const seen = { remoteMuteOn: false, remoteMuteOffAfter: false, remoteCam: false, remoteShare: false };

// ── Drawing ────────────────────────────────────────────────────────────────

function showNote(text, ms = 7000) {
  const el = $('note');
  el.textContent = text;
  el.hidden = !text;
  clearTimeout(timers.note);
  if (text && ms) timers.note = setTimeout(() => (el.hidden = true), ms);
}

function render() {
  if (!view) return;
  const screen = view.state === 'idle' ? 'ended' : view.state;
  document.body.dataset.screen = screen;
  const name = (view.other && view.other.name) || 'Someone';
  document.title = `Call with ${name}`;
  $('initials').textContent = R.initials(name);
  $('name').textContent = name;
  $('words').textContent = view.words || '';
  $('detail').textContent = view.detail || '';
  $('answer-video').hidden = false;

  if (screen === 'incoming-ringing') startTone('in');
  else if (screen === 'outgoing-ringing') startTone('out');
  else stopTone();

  if ((screen === 'connecting' || screen === 'active') && view.peerReady && !peerStarted) startPeer();
  if (screen === 'ended') teardown();

  renderControls();
  renderStage();
  renderClock();
}

function renderControls() {
  const mute = $('mute');
  mute.setAttribute('aria-pressed', String(muted));
  $('mute-label').textContent = muted ? 'Unmute' : 'Mute';
  mute.disabled = noMic;
  mute.title = noMic ? 'No microphone: you can still listen' : muted ? 'Unmute your microphone' : 'Mute your microphone';
  const cam = $('camera');
  cam.setAttribute('aria-pressed', String(camOn));
  $('camera-label').textContent = camOn ? 'Camera off' : 'Camera on';
  cam.title = camOn ? 'Turn your camera off' : 'Turn your camera on';
  const share = $('share');
  share.setAttribute('aria-pressed', String(sharing));
  $('share-label').textContent = sharing ? 'Stop sharing' : 'Share screen';
  share.title = sharing ? 'Stop sharing your screen' : 'Share a screen or a window';
  const live = view && (view.state === 'connecting' || view.state === 'active');
  for (const id of ['camera', 'share']) $(id).disabled = !live || !lanes;
}

function renderStage() {
  const live = Boolean(view && (view.state === 'connecting' || view.state === 'active'));
  const showScreen = live && remote.share;
  const showCam = live && remote.cam;
  $('remote-screen').hidden = !showScreen;
  $('remote-cam').hidden = !(showCam && !showScreen);
  $('remote-cam-small').hidden = !(showCam && showScreen);
  $('stage').classList.toggle('stage--video', showScreen || showCam);
  $('local-cam').hidden = !(live && camOn);
  $('remote-muted').hidden = !(live && remote.mute);
  $('route').hidden = !(view && view.state === 'active' && route);
  $('route').textContent = route === 'relay' ? 'Relayed' : 'Direct';
  $('route').title =
    route === 'relay'
      ? 'This call goes through the relay server because the networks would not let the two computers meet'
      : 'This call goes straight between the two computers';
}

function renderClock() {
  const el = $('timer');
  const on = Boolean(view && view.state === 'active' && view.connectedAt);
  el.hidden = !on;
  clearInterval(timers.clock);
  if (!on) return;
  const tick = () => (el.textContent = R.clock((Date.now() - view.connectedAt) / 1000));
  tick();
  timers.clock = setInterval(tick, 1000);
}

// ── Tones (WebAudio; no sound files) ───────────────────────────────────────

let tone = null;

function startTone(kind) {
  if (tone && tone.kind === kind) return;
  stopTone();
  let ctx;
  try {
    ctx = new AudioContext();
  } catch {
    return;
  }
  if (speakerId && typeof ctx.setSinkId === 'function') ctx.setSinkId(speakerId).catch(() => {});
  const gain = ctx.createGain();
  gain.gain.value = 0;
  gain.connect(ctx.destination);
  // Ringing in: a two-note warble, loud enough to hear across a room.
  // Ringing out: the soft, slow ring-back a phone plays to the caller.
  const notes = kind === 'in' ? [659.25, 830.6] : [425];
  const level = kind === 'in' ? 0.16 : 0.05;
  const oscs = notes.map((f) => {
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.value = f;
    o.connect(gain);
    o.start();
    return o;
  });
  const bursts = kind === 'in' ? [[0, 0.45], [0.65, 1.1]] : [[0, 1.2]];
  const period = kind === 'in' ? 2.8 : 4.2;
  const schedule = () => {
    const t0 = ctx.currentTime + 0.05;
    for (const [on, off] of bursts) {
      gain.gain.setValueAtTime(0, t0 + on);
      gain.gain.linearRampToValueAtTime(level, t0 + on + 0.03);
      gain.gain.setValueAtTime(level, t0 + off - 0.03);
      gain.gain.linearRampToValueAtTime(0, t0 + off);
    }
  };
  schedule();
  const timer = setInterval(schedule, period * 1000);
  tone = {
    kind,
    ctx,
    stop() {
      clearInterval(timer);
      for (const o of oscs) {
        try {
          o.stop();
        } catch {
          // already stopped
        }
      }
      ctx.close().catch(() => {});
    }
  };
}

function stopTone() {
  if (tone) tone.stop();
  tone = null;
}

// ── Devices ────────────────────────────────────────────────────────────────

async function refreshDevices() {
  try {
    devices = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications'
    );
  } catch {
    devices = [];
  }
  return devices;
}

function saved(kind) {
  return (view && view.devices && view.devices[kind]) || null;
}

const MAC_PRIVACY = 'System Settings, Privacy & Security';

async function getMic({ useDefault = false } = {}) {
  const access = await Call.mediaAccess('microphone');
  if (access !== 'granted') {
    noMic = true;
    showNote(
      view && view.platform === 'darwin'
        ? `The microphone is switched off for ACOMS Launcher. Switch it on in ${MAC_PRIVACY}, Microphone. You can still listen.`
        : 'Microphone permission was refused. You can still listen.',
      0
    );
    renderControls();
    return;
  }
  await refreshDevices();
  const pick = useDefault ? { id: '', fellBack: false } : R.pickDevice(devices, 'audioinput', saved('mic'));
  const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: pick.id ? { ...base, deviceId: { exact: pick.id } } : base
    });
  } catch (err) {
    if (pick.id) return getMic({ useDefault: true });
    noMic = true;
    showNote(
      err && err.name === 'NotAllowedError'
        ? 'Microphone permission was refused. You can still listen.'
        : 'No microphone found. You can still listen.',
      0
    );
    renderControls();
    return;
  }
  const old = micTrack;
  micTrack = stream.getAudioTracks()[0];
  micTrack.enabled = !muted;
  micTrack.addEventListener('ended', () => deviceGone('mic'));
  noMic = false;
  if (lanes) await lanes.audio.sender.replaceTrack(micTrack).catch(() => {});
  if (old && old !== micTrack) old.stop();
  if (pick.fellBack) showNote('Your chosen microphone is not plugged in. Using the computer’s default.');
  renderControls();
}

async function setCamera(on, { useDefault = false } = {}) {
  camWanted = on;
  if (!on) {
    camOn = false;
    if (lanes) await lanes.camera.sender.replaceTrack(null).catch(() => {});
    if (camTrack) camTrack.stop();
    camTrack = null;
    $('local-cam').srcObject = null;
    renderControls();
    renderStage();
    sendState();
    return;
  }
  const access = await Call.mediaAccess('camera');
  if (access !== 'granted') {
    camWanted = false;
    showNote(
      view && view.platform === 'darwin'
        ? `The camera is switched off for ACOMS Launcher. Switch it on in ${MAC_PRIVACY}, Camera.`
        : 'Camera permission was refused.'
    );
    return;
  }
  await refreshDevices();
  const pick = useDefault ? { id: '', fellBack: false } : R.pickDevice(devices, 'videoinput', saved('camera'));
  const base = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: pick.id ? { ...base, deviceId: { exact: pick.id } } : base
    });
  } catch {
    if (pick.id) return setCamera(true, { useDefault: true });
    camWanted = false;
    showNote('No camera found, or it is in use by another app.');
    renderControls();
    return;
  }
  if (!camWanted) {
    // Turned off again while it was starting.
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const old = camTrack;
  camTrack = stream.getVideoTracks()[0];
  camTrack.addEventListener('ended', () => deviceGone('camera'));
  $('local-cam').srcObject = new MediaStream([camTrack]);
  camOn = true;
  if (lanes) await lanes.camera.sender.replaceTrack(camTrack).catch(() => {});
  if (old && old !== camTrack) old.stop();
  if (pick.fellBack) showNote('Your chosen camera is not plugged in. Using the computer’s default.');
  renderControls();
  renderStage();
  sendState();
}

async function applySpeaker(id) {
  speakerId = id || '';
  const audio = $('remote-audio');
  if (typeof audio.setSinkId === 'function') {
    try {
      await audio.setSinkId(speakerId);
    } catch {
      speakerId = '';
      await audio.setSinkId('').catch(() => {});
    }
  }
  if (tone && typeof tone.ctx.setSinkId === 'function') tone.ctx.setSinkId(speakerId).catch(() => {});
}

// A headset unplugged mid-call: back to the computer's default, call kept.
async function deviceGone(kind) {
  if (torndown) return;
  if (kind === 'mic') {
    showNote('Microphone unplugged. Switched to the computer’s default.');
    await getMic({ useDefault: true });
  } else if (kind === 'camera' && camOn) {
    showNote('Camera unplugged. Switched to the computer’s default.');
    await setCamera(true, { useDefault: true });
  }
}

navigator.mediaDevices.addEventListener('devicechange', async () => {
  if (torndown) return;
  await refreshDevices();
  if (speakerId && !devices.some((d) => d.kind === 'audiooutput' && d.deviceId === speakerId)) {
    showNote('Speaker unplugged. Switched to the computer’s default.');
    await applySpeaker('');
  }
  if (micTrack && micTrack.readyState === 'ended') deviceGone('mic');
  if (!$('settings').hidden) fillSettings();
});

// ── Settings ───────────────────────────────────────────────────────────────

function fillSelect(select, kind, currentId) {
  select.replaceChildren();
  const def = document.createElement('option');
  def.value = '';
  def.textContent = 'Computer’s default';
  select.append(def);
  let n = 0;
  for (const d of devices.filter((x) => x.kind === kind)) {
    n += 1;
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `${kind === 'audioinput' ? 'Microphone' : kind === 'audiooutput' ? 'Speaker' : 'Camera'} ${n}`;
    select.append(o);
  }
  select.value = devices.some((d) => d.kind === kind && d.deviceId === currentId) ? currentId : '';
}

async function fillSettings() {
  await refreshDevices();
  const micId = micTrack ? micTrack.getSettings().deviceId : '';
  const camId = camTrack ? camTrack.getSettings().deviceId : R.pickDevice(devices, 'videoinput', saved('camera')).id;
  fillSelect($('pick-mic'), 'audioinput', saved('mic') ? micId : '');
  fillSelect($('pick-speaker'), 'audiooutput', speakerId);
  fillSelect($('pick-camera'), 'videoinput', saved('camera') ? camId : '');
  const note = $('settings-note');
  note.hidden = !noMic;
  note.textContent = noMic ? 'No microphone is working. You can still listen.' : '';
}

async function openSettings() {
  $('picker').hidden = true;
  $('settings').hidden = false;
  await fillSettings();
}

function deviceOf(select) {
  const id = select.value;
  if (!id) return null;
  const d = devices.find((x) => x.deviceId === id);
  return { id, label: d ? d.label : '' };
}

async function saveDevice(kind, select) {
  const devicesNow = await Call.saveDevice(kind, deviceOf(select));
  if (devicesNow && view) view.devices = devicesNow;
}

$('pick-mic').addEventListener('change', async () => {
  await saveDevice('mic', $('pick-mic'));
  if (peerStarted && !torndown) await getMic();
});
$('pick-speaker').addEventListener('change', async () => {
  await saveDevice('speaker', $('pick-speaker'));
  await applySpeaker($('pick-speaker').value);
});
$('pick-camera').addEventListener('change', async () => {
  await saveDevice('camera', $('pick-camera'));
  if (camOn) await setCamera(true);
});

// ── Screen share ───────────────────────────────────────────────────────────

function sourceButton(s) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'source';
  btn.title = `Share ${s.name}`;
  if (s.thumb) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = s.thumb;
    btn.append(img);
  } else {
    const blank = document.createElement('div');
    blank.className = 'source__blank';
    btn.append(blank);
  }
  const name = document.createElement('span');
  name.className = 'source__name';
  name.textContent = s.name;
  btn.append(name);
  btn.addEventListener('click', () => shareSource(s.id));
  return btn;
}

let lastSources = [];
let sourcesLoading = Promise.resolve([]);

function waiting(text) {
  const p = document.createElement('p');
  p.className = 'sources__empty';
  p.textContent = text;
  return p;
}

function fillSources(el, list, empty) {
  el.replaceChildren();
  if (list.length === 0) el.append(waiting(empty));
  for (const s of list) el.append(sourceButton(s));
}

async function openPicker() {
  $('settings').hidden = true;
  const note = $('picker-note');
  note.hidden = true;
  if (view && view.platform === 'darwin') {
    const st = await Call.mediaAccess('screen');
    if (st !== 'granted') {
      note.hidden = false;
      note.textContent = `Screen sharing needs permission on this Mac: open ${MAC_PRIVACY}, Screen Recording (or Screen & System Audio Recording), switch on ACOMS Launcher, then quit and reopen the Launcher.`;
    }
  }
  $('picker-screens').replaceChildren(waiting('Looking for screens…'));
  $('picker-windows').replaceChildren(waiting('Looking for windows…'));
  $('picker').hidden = false;
  lastSources = [];
  // Screens first: windows can take several seconds to picture.
  const screens = Call.sources('screen');
  const windows = Call.sources('window');
  sourcesLoading = screens;
  const s = await screens;
  lastSources = [...s, ...lastSources];
  if (!$('picker').hidden) fillSources($('picker-screens'), s, 'No screens to share.');
  const w = await windows;
  lastSources = [...lastSources, ...w];
  if (!$('picker').hidden) fillSources($('picker-windows'), w, 'No other windows open.');
}

async function shareSource(id) {
  $('picker').hidden = true;
  if (!lanes) return;
  const ok = await Call.pickSource(id);
  if (!ok) {
    showNote('That screen or window is no longer there.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false });
  } catch {
    showNote('Could not share that screen or window.');
    return;
  }
  const old = screenTrack;
  screenTrack = stream.getVideoTracks()[0];
  // Text on a shared screen should stay sharp rather than smooth.
  screenTrack.contentHint = 'detail';
  screenTrack.addEventListener('ended', () => stopShare());
  await lanes.screen.sender.replaceTrack(screenTrack).catch(() => {});
  if (old && old !== screenTrack) old.stop();
  sharing = true;
  renderControls();
  sendState();
}

async function stopShare() {
  if (lanes) await lanes.screen.sender.replaceTrack(null).catch(() => {});
  if (screenTrack) screenTrack.stop();
  screenTrack = null;
  sharing = false;
  renderControls();
  sendState();
}

// ── The connection ─────────────────────────────────────────────────────────

function sendDc(msg) {
  if (dc && dc.readyState === 'open') {
    try {
      dc.send(JSON.stringify(msg));
    } catch {
      // closing
    }
  }
}

function sendState() {
  sendDc({ t: 'state', mute: muted || noMic, cam: camOn, share: sharing });
}

function wireDataChannel() {
  dc.addEventListener('open', sendState);
  dc.addEventListener('message', (event) => {
    let msg = null;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'state') {
      const was = remote.mute;
      remote = { mute: msg.mute === true, cam: msg.cam === true, share: msg.share === true };
      if (remote.mute) seen.remoteMuteOn = true;
      if (was && !remote.mute && seen.remoteMuteOn) seen.remoteMuteOffAfter = true;
      if (remote.cam) seen.remoteCam = true;
      if (remote.share) seen.remoteShare = true;
      renderStage();
    } else if (msg.t === 'bye') {
      Call.remoteBye();
    }
  });
}

function attachRemote() {
  $('remote-audio').srcObject = new MediaStream([lanes.audio.receiver.track]);
  const cam = new MediaStream([lanes.camera.receiver.track]);
  $('remote-cam').srcObject = cam;
  $('remote-cam-small').srcObject = cam;
  $('remote-screen').srcObject = new MediaStream([lanes.screen.receiver.track]);
  applySpeaker(speakerId);
}

async function applyLocalTracks() {
  if (!lanes) return;
  if (micTrack) await lanes.audio.sender.replaceTrack(micTrack).catch(() => {});
  if (camTrack) await lanes.camera.sender.replaceTrack(camTrack).catch(() => {});
  if (screenTrack) await lanes.screen.sender.replaceTrack(screenTrack).catch(() => {});
  renderControls();
}

function desc(d) {
  return { type: d.type, sdp: d.sdp };
}

async function makeOffer(iceRestart) {
  if (!pc || torndown) return;
  const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : {});
  await pc.setLocalDescription(offer);
  Call.signal('offer', desc(pc.localDescription));
}

function startPeer() {
  peerStarted = true;
  pc = new RTCPeerConnection({ iceServers: Array.isArray(view.iceServers) ? view.iceServers : [], bundlePolicy: 'max-bundle' });
  // Negotiated on both sides with the same id, so neither waits for the other
  // to announce it.
  dc = pc.createDataChannel('ctl', { negotiated: true, id: 0 });
  wireDataChannel();
  pc.addEventListener('icecandidate', (event) => {
    if (event.candidate) Call.signal('candidate', event.candidate.toJSON());
  });
  pc.addEventListener('iceconnectionstatechange', onIceState);
  timers.connect = setTimeout(() => {
    if (!connectedOnce && !torndown) Call.failed();
  }, R.CONNECT_TIMEOUT_MS);

  if (view.video) camWanted = true;
  if (view.role === 'caller') {
    lanes = {
      audio: pc.addTransceiver('audio', { direction: 'sendrecv' }),
      camera: pc.addTransceiver('video', { direction: 'sendrecv' }),
      screen: pc.addTransceiver('video', { direction: 'sendrecv' })
    };
    attachRemote();
    renderControls();
    signalChain = signalChain.then(async () => {
      await getMic();
      if (view && view.video) await setCamera(true);
      await makeOffer(false);
    }).catch((err) => console.error('offer failed', err));
  } else {
    // The callee's lanes come with the caller's offer.
    getMic();
    if (view.video) setCamera(true);
  }
}

function handleSignals(list) {
  for (const s of Array.isArray(list) ? list : []) {
    signalChain = signalChain.then(() => handleSignal(s)).catch((err) => console.error('signal failed', s.kind, err));
  }
}

async function handleSignal(s) {
  if (!pc || torndown || !s) return;
  if (s.kind === 'offer' && view.role === 'callee') {
    await pc.setRemoteDescription(s.payload);
    if (!lanes) {
      const t = pc.getTransceivers();
      lanes = { audio: t[0], camera: t[1], screen: t[2] };
      for (const x of t.slice(0, 3)) x.direction = 'sendrecv';
      attachRemote();
      await applyLocalTracks();
    }
    await flushCandidates();
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    Call.signal('answer', desc(pc.localDescription));
  } else if (s.kind === 'answer' && view.role === 'caller') {
    if (pc.signalingState !== 'have-local-offer') return;
    await pc.setRemoteDescription(s.payload);
    await flushCandidates();
  } else if (s.kind === 'candidate') {
    if (!s.payload) return;
    if (!pc.remoteDescription) pendingCandidates.push(s.payload);
    else await pc.addIceCandidate(s.payload).catch(() => {});
  } else if (s.kind === 'restart' && view.role === 'caller') {
    await restart();
  }
}

async function flushCandidates() {
  const list = pendingCandidates;
  pendingCandidates = [];
  for (const c of list) await pc.addIceCandidate(c).catch(() => {});
}

async function readRoute() {
  if (!pc) return null;
  try {
    const report = await pc.getStats();
    return R.routeFromStats([...report.values()]);
  } catch {
    return null;
  }
}

function showReconnecting(on) {
  $('reconnecting').hidden = !on;
}

// Try a fresh set of network routes: the caller makes a new offer, the
// callee asks the caller for one.
async function restart() {
  if (!pc || torndown) return;
  const now = Date.now();
  if (now - lastRestartAt < 3000) return;
  lastRestartAt = now;
  reconnects += 1;
  Call.stats({ reconnects });
  if (view.role === 'caller') {
    await makeOffer(true).catch((err) => console.error('restart offer failed', err));
  } else {
    Call.signal('restart', {});
  }
}

function startRecovering() {
  showReconnecting(true);
  if (!timers.recover) {
    timers.recover = setTimeout(() => {
      if (!torndown) Call.failed();
    }, R.RECOVER_TIMEOUT_MS);
  }
  // The callee keeps asking until it is back.
  if (view.role === 'callee' && !timers.ask) {
    timers.ask = setInterval(() => signalChain.then(restart), 5000);
  }
}

function recovered() {
  clearTimeout(timers.disconnect);
  timers.disconnect = null;
  clearTimeout(timers.recover);
  timers.recover = null;
  clearInterval(timers.ask);
  timers.ask = null;
  showReconnecting(false);
}

async function onIceState() {
  if (!pc || torndown) return;
  const s = pc.iceConnectionState;
  if (s === 'connected' || s === 'completed') {
    recovered();
    route = (await readRoute()) || route || 'direct';
    if (!connectedOnce) {
      connectedOnce = true;
      clearTimeout(timers.connect);
      Call.connected({ route });
      sendState();
      timers.stats = setInterval(async () => {
        const r = await readRoute();
        if (r && r !== route) {
          route = r;
          Call.stats({ route });
          renderStage();
        }
      }, 5000);
    } else {
      Call.stats({ route, reconnects });
    }
    renderStage();
  } else if (s === 'disconnected') {
    if (!connectedOnce) return;
    startRecovering();
    clearTimeout(timers.disconnect);
    timers.disconnect = setTimeout(() => signalChain.then(restart), R.DISCONNECT_GRACE_MS);
  } else if (s === 'failed') {
    if (connectedOnce) startRecovering();
    signalChain = signalChain.then(restart);
  }
}

function teardown() {
  if (torndown) return;
  torndown = true;
  stopTone();
  for (const key of Object.keys(timers)) {
    clearTimeout(timers[key]);
    clearInterval(timers[key]);
  }
  showReconnecting(false);
  $('picker').hidden = true;
  $('settings').hidden = true;
  for (const t of [micTrack, camTrack, screenTrack]) if (t) t.stop();
  micTrack = camTrack = screenTrack = null;
  camOn = sharing = false;
  remote = { mute: false, cam: false, share: false };
  if (pc) {
    try {
      pc.close();
    } catch {
      // closed
    }
  }
  for (const id of ['remote-audio', 'remote-cam', 'remote-cam-small', 'remote-screen', 'local-cam']) $(id).srcObject = null;
}

// ── Buttons ────────────────────────────────────────────────────────────────

function hangUp() {
  sendDc({ t: 'bye' });
  Call.hangup();
}

$('answer').addEventListener('click', () => Call.answer(false));
$('answer-video').addEventListener('click', () => Call.answer(true));
$('decline').addEventListener('click', () => Call.hangup());
$('cancel').addEventListener('click', () => Call.hangup());
$('hangup').addEventListener('click', hangUp);
$('close').addEventListener('click', () => Call.close());
$('open-chat').addEventListener('click', () => Call.openChat());
$('mute').addEventListener('click', () => setMuted(!muted));
$('camera').addEventListener('click', () => setCamera(!camOn));
$('share').addEventListener('click', () => (sharing ? stopShare() : openPicker()));
$('settings-btn').addEventListener('click', () => ($('settings').hidden ? openSettings() : ($('settings').hidden = true)));
$('picker-close').addEventListener('click', () => ($('picker').hidden = true));
$('settings-close').addEventListener('click', () => ($('settings').hidden = true));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    $('picker').hidden = true;
    $('settings').hidden = true;
  }
});

function setMuted(on) {
  if (noMic) return;
  muted = on;
  if (micTrack) micTrack.enabled = !muted;
  renderControls();
  sendState();
}

// ── From the main process ──────────────────────────────────────────────────

Call.onState((next) => {
  const firstDevices = !view;
  view = next;
  if (!view) return;
  if (firstDevices && view.devices && view.devices.speaker) {
    refreshDevices().then(() => {
      const pick = R.pickDevice(devices, 'audiooutput', view.devices.speaker);
      applySpeaker(pick.id);
    });
  }
  render();
});

Call.onSignals(handleSignals);

Call.onCommand(async (command) => {
  if (!command || typeof command !== 'object') return;
  switch (command.cmd) {
    case 'bye':
      sendDc({ t: 'bye' });
      break;
    // The dev autopilot (call-autotest.js); harmless in normal use.
    case 'camera':
      await setCamera(command.on === true);
      break;
    case 'mute':
      setMuted(command.on === true);
      break;
    case 'picker':
      if (command.open) await openPicker();
      else $('picker').hidden = true;
      break;
    case 'share-first': {
      if ($('picker').hidden) await openPicker();
      else await sourcesLoading;
      const first = lastSources.find((s) => s.kind === 'screen') || lastSources[0];
      if (first) await shareSource(first.id);
      break;
    }
    case 'settings':
      if (command.open) await openSettings();
      else $('settings').hidden = true;
      break;
    case 'hangup':
      hangUp();
      break;
    case 'report':
      Call.autotestReport(await autotestReport());
      break;
    default:
      break;
  }
});

async function inbound(receiver) {
  try {
    const report = await receiver.getStats();
    for (const r of report.values()) {
      if (r.type === 'inbound-rtp') return r;
    }
  } catch {
    // no stats yet
  }
  return null;
}

async function autotestReport() {
  const out = {
    connected: connectedOnce,
    route,
    reconnects,
    noMic,
    local: { muted, camOn, sharing },
    seen: { ...seen },
    remoteState: { ...remote },
    audio: null,
    camera: null,
    screen: null
  };
  if (lanes) {
    const a = await inbound(lanes.audio.receiver);
    const c = await inbound(lanes.camera.receiver);
    const s = await inbound(lanes.screen.receiver);
    out.audio = { trackState: lanes.audio.receiver.track.readyState, bytesReceived: a ? a.bytesReceived || 0 : 0, packetsReceived: a ? a.packetsReceived || 0 : 0 };
    out.camera = { framesDecoded: c ? c.framesDecoded || 0 : 0, width: c ? c.frameWidth || 0 : 0, height: c ? c.frameHeight || 0 : 0 };
    out.screen = { framesDecoded: s ? s.framesDecoded || 0 : 0, width: s ? s.frameWidth || 0 : 0, height: s ? s.frameHeight || 0 : 0 };
  }
  return out;
}

Call.ready();
