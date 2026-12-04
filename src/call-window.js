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
let selfHidden = false; // the person hid their own preview (they are still seen)
let deviceTestMode = false;
// Reconnect bookkeeping, also what the dev autopilot reports.
const recon = { reconnectingShown: false, recoveries: 0, restartRequestsSent: 0, restartsFromRequest: 0, iceRestartOffers: 0 };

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
  if (screen === 'device-test') {
    enterDeviceTest();
    return;
  }
  if (deviceTestMode) leaveDeviceTest();
  const name = (view.other && view.other.name) || 'Someone';
  document.title = `Call with ${name}`;
  $('remote-tile-label').textContent = name;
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
  $('stage').classList.toggle('stage--video', showScreen || showCam);

  // With their screen on the stage, the camera pictures go in a strip beside
  // it (below it in a narrow window), so nothing covers what is shared.
  // Otherwise my picture sits small over their camera.
  const stripMode = showScreen;
  const selfShown = live && camOn && !selfHidden;
  const tile = $('self-tile');
  const home = stripMode ? $('strip') : $('stage');
  if (tile.parentNode !== home) {
    home.append(tile);
    $('local-cam').play().catch(() => {});
  }
  tile.classList.toggle('tile--pip', !stripMode);
  tile.hidden = !selfShown;
  $('remote-tile').hidden = !(stripMode && showCam);
  $('strip').hidden = !(stripMode && (showCam || selfShown));
  if (!$('remote-tile').hidden) $('remote-cam-small').play().catch(() => {});
  $('show-self').hidden = !(live && camOn && selfHidden);
  $('remote-muted').hidden = !(live && remote.mute);
  $('route').hidden = !(view && view.state === 'active' && route);
  $('route').textContent = route === 'relay' ? 'Relayed' : 'Direct';
  if (!$('route').hidden) shownRouteLabel = $('route').textContent;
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
let shownRouteLabel = ''; // what the Direct / Relayed tag last said on screen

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
  const micId = micTrack ? micTrack.getSettings().deviceId : R.pickDevice(devices, 'audioinput', saved('mic')).id;
  const camId = camTrack ? camTrack.getSettings().deviceId : R.pickDevice(devices, 'videoinput', saved('camera')).id;
  const spkId = speakerId || R.pickDevice(devices, 'audiooutput', saved('speaker')).id;
  fillSelect($('pick-mic'), 'audioinput', saved('mic') ? micId : '');
  fillSelect($('pick-speaker'), 'audiooutput', saved('speaker') ? spkId : '');
  fillSelect($('pick-camera'), 'videoinput', saved('camera') ? camId : '');
  const note = $('settings-note');
  note.hidden = !noMic || deviceTestMode;
  note.textContent = noMic ? 'No microphone is working in this call. You can still listen.' : '';
}

async function openSettings() {
  $('picker').hidden = true;
  $('settings').hidden = false;
  await fillSettings();
  startChecks();
}

function closeSettings() {
  stopChecks();
  $('settings').hidden = true;
  if (deviceTestMode) Call.close();
}

// ── Checking the microphone, speaker and camera ────────────────────────────
// In Settings during a call, and the whole window for "Check microphone and
// camera" from chat. A live level bar for the microphone, a test sound for the
// speaker, a preview for the camera, and plain words when one is missing or
// blocked. Test streams are stopped as soon as the check closes.

const check = { micStream: null, camStream: null, ctx: null, raf: null, peak: 0, token: 0 };

function setStatus(id, text, bad) {
  const el = $(id);
  el.textContent = text || '';
  el.hidden = !text;
  el.classList.toggle('field__status--bad', Boolean(bad));
}

function mediaProblem(err, what) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return view && view.platform === 'darwin'
      ? `The ${what} is switched off for ACOMS Launcher. Switch it on in ${MAC_PRIVACY}, ${what === 'microphone' ? 'Microphone' : 'Camera'}.`
      : `The ${what} is blocked for ACOMS Launcher.`;
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return `No ${what} found. Is it plugged in?`;
  if (name === 'NotReadableError' || name === 'AbortError') return `The ${what} is in use by another app, or not working.`;
  return `The ${what} did not start.`;
}

async function testStream(kind) {
  const what = kind === 'audio' ? 'microphone' : 'camera';
  const access = await Call.mediaAccess(what);
  if (access !== 'granted') throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' });
  const id = $(kind === 'audio' ? 'pick-mic' : 'pick-camera').value;
  const base = kind === 'audio' ? { echoCancellation: true } : { width: { ideal: 640 }, height: { ideal: 360 } };
  return navigator.mediaDevices.getUserMedia({ [kind]: id ? { ...base, deviceId: { exact: id } } : base });
}

function startMeter(track) {
  try {
    check.ctx = new AudioContext();
    const src = check.ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = check.ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    const bar = $('mic-level');
    const tick = () => {
      analyser.getFloatTimeDomainData(data);
      let sum = 0;
      for (const v of data) sum += v * v;
      const level = Math.min(1, Math.sqrt(sum / data.length) * 5);
      check.peak = Math.max(check.peak, level);
      bar.style.width = `${Math.round(level * 100)}%`;
      check.raf = requestAnimationFrame(tick);
    };
    tick();
  } catch {
    setStatus('mic-status', 'The level bar could not start.', true);
  }
}

async function startChecks() {
  stopChecks();
  const token = ++check.token;
  check.peak = 0;
  const stale = () => token !== check.token || $('settings').hidden;

  // Microphone: the call's own, or a test one.
  let mic = micTrack && micTrack.readyState === 'live' ? micTrack : null;
  if (!mic) {
    try {
      check.micStream = await testStream('audio');
      mic = check.micStream.getAudioTracks()[0];
    } catch (err) {
      if (stale()) return;
      setStatus('mic-status', mediaProblem(err, 'microphone'), true);
    }
  }
  if (stale()) return stopChecks();
  if (mic) {
    startMeter(mic);
    setStatus('mic-status', muted ? 'You are muted in the call, but the bar still shows what the microphone hears.' : 'Speak and the bar moves.');
  }

  // Speaker: there is always the computer's default; say if none is listed.
  const outs = devices.filter((d) => d.kind === 'audiooutput');
  setStatus('speaker-status', outs.length === 0 ? 'No speaker or headphones found. The computer’s default is used.' : '', outs.length === 0);

  // Camera: the call's own picture, or a test one.
  let cam = camTrack && camTrack.readyState === 'live' ? camTrack : null;
  if (!cam) {
    try {
      check.camStream = await testStream('video');
      cam = check.camStream.getVideoTracks()[0];
    } catch (err) {
      if (stale()) return;
      setStatus('cam-status', mediaProblem(err, 'camera'), true);
    }
  }
  if (stale()) return stopChecks();
  const preview = $('cam-preview');
  preview.hidden = !cam;
  if (cam) {
    preview.srcObject = new MediaStream([cam]);
    preview.play().catch(() => {});
    setStatus('cam-status', '');
  }
}

function stopChecks() {
  check.token += 1;
  if (check.raf) cancelAnimationFrame(check.raf);
  check.raf = null;
  if (check.ctx) check.ctx.close().catch(() => {});
  check.ctx = null;
  for (const s of [check.micStream, check.camStream]) if (s) s.getTracks().forEach((t) => t.stop());
  check.micStream = check.camStream = null;
  $('mic-level').style.width = '0';
  $('cam-preview').srcObject = null;
  $('cam-preview').hidden = true;
}

// Three short notes on the chosen speaker.
async function playTestSound() {
  const id = $('pick-speaker').value || '';
  let ctx;
  try {
    ctx = new AudioContext();
    if (id && typeof ctx.setSinkId === 'function') await ctx.setSinkId(id);
  } catch {
    setStatus('speaker-status', 'Could not play on that speaker. Is it plugged in?', true);
    if (ctx) ctx.close().catch(() => {});
    return;
  }
  const t0 = ctx.currentTime + 0.05;
  [523.25, 659.25, 783.99].forEach((f, i) => {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = f;
    o.connect(g);
    g.connect(ctx.destination);
    const at = t0 + i * 0.22;
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(0.2, at + 0.02);
    g.gain.linearRampToValueAtTime(0, at + 0.2);
    o.start(at);
    o.stop(at + 0.22);
  });
  const label = $('pick-speaker').selectedOptions[0];
  setStatus('speaker-status', `Playing on ${label ? label.textContent : 'the computer’s default'}. Did you hear three notes?`);
  setTimeout(() => ctx.close().catch(() => {}), 1200);
}

function enterDeviceTest() {
  if (deviceTestMode) return;
  deviceTestMode = true;
  document.title = 'Check microphone and camera';
  $('settings-title').textContent = 'Check microphone and camera';
  $('settings').hidden = false;
  fillSettings().then(startChecks);
}

function leaveDeviceTest() {
  deviceTestMode = false;
  stopChecks();
  $('settings').hidden = true;
  $('settings-title').textContent = 'Settings';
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
  startChecks();
});
$('pick-speaker').addEventListener('change', async () => {
  await saveDevice('speaker', $('pick-speaker'));
  await applySpeaker($('pick-speaker').value);
});
$('pick-camera').addEventListener('change', async () => {
  await saveDevice('camera', $('pick-camera'));
  if (camOn) await setCamera(true);
  startChecks();
});
$('test-sound').addEventListener('click', playTestSound);

// ── Screen share ───────────────────────────────────────────────────────────

function sourceButton(s) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'source';
  btn.title = `Share ${s.name}`;
  btn.dataset.id = s.id;
  const blank = document.createElement('div');
  blank.className = 'source__blank';
  btn.append(blank);
  if (s.thumb) setThumb(btn, s.thumb);
  const name = document.createElement('span');
  name.className = 'source__name';
  name.textContent = s.name;
  btn.append(name);
  btn.addEventListener('click', () => shareSource(s.id));
  return btn;
}

function setThumb(btn, thumb) {
  const img = document.createElement('img');
  img.alt = '';
  img.src = thumb;
  btn.firstChild.replaceWith(img);
}

let lastSources = [];
let sourcesLoading = Promise.resolve([]);
let pickerToken = 0;
// How long the picker took to fill, for the developers' smoke test.
let pickerTimings = null;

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

function fillThumbs(el, list) {
  for (const s of list) {
    if (!s.thumb) continue;
    const btn = el.querySelector(`[data-id="${CSS.escape(s.id)}"]`);
    if (btn) setThumb(btn, s.thumb);
  }
}

// Fetch the screens' pictures in the background once the call is up, so the
// picker has them when it is opened (a few seconds old is fine for a picker).
// Not the windows': on this PC they take 7 to 11 seconds, and the system does
// one fetch at a time, so a picker opened meanwhile would wait behind them.
function prefetchSources() {
  Call.sources('screen', true).catch(() => {});
}

// The picker opens at once: names first (instant), then the pictures, screens
// before windows (on a busy PC the windows' pictures take several seconds).
async function openPicker() {
  $('settings').hidden = true;
  stopChecks();
  const note = $('picker-note');
  note.hidden = true;
  const token = ++pickerToken;
  const t0 = performance.now();
  pickerTimings = {};
  $('picker-screens').replaceChildren(waiting('Looking for screens…'));
  $('picker-windows').replaceChildren(waiting('Looking for windows…'));
  $('picker').hidden = false;
  if (view && view.platform === 'darwin') {
    const st = await Call.mediaAccess('screen');
    if (st !== 'granted') {
      note.hidden = false;
      note.textContent = `Screen sharing needs permission on this Mac: open ${MAC_PRIVACY}, Screen Recording (or Screen & System Audio Recording), switch on ACOMS Launcher, then quit and reopen the Launcher.`;
    }
  }
  const live = () => token === pickerToken && !$('picker').hidden;
  lastSources = [];
  sourcesLoading = Call.sources('screen', false);
  const screens = await sourcesLoading;
  if (!live()) return;
  lastSources = [...screens];
  fillSources($('picker-screens'), screens, 'No screens to share.');
  pickerTimings.screenNamesMs = Math.round(performance.now() - t0);
  const windows = await Call.sources('window', false);
  if (!live()) return;
  lastSources = [...screens, ...windows];
  fillSources($('picker-windows'), windows, 'No other windows open.');
  pickerTimings.windowNamesMs = Math.round(performance.now() - t0);
  // The pictures fill in behind (openPicker returns once the names are up).
  // Both asked at once; usually already fetched in the background when the
  // call connected (prefetchSources), so they are there straight away.
  const screenPics = Call.sources('screen', true);
  const windowPics = Call.sources('window', true);
  (async () => {
    const sp = await screenPics;
    if (!live()) return;
    fillThumbs($('picker-screens'), sp);
    pickerTimings.screenPicturesMs = Math.round(performance.now() - t0);
    const wp = await windowPics;
    if (!live()) return;
    fillThumbs($('picker-windows'), wp);
    pickerTimings.windowPicturesMs = Math.round(performance.now() - t0);
  })().catch(() => {});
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
  const dev = view.dev || {};
  pc = new RTCPeerConnection({
    iceServers: Array.isArray(view.iceServers) ? view.iceServers : [],
    bundlePolicy: 'max-bundle',
    // Developers only (the smoke test): every call through the relay.
    ...(dev.forceRelay ? { iceTransportPolicy: 'relay' } : {})
  });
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
  }, giveUpMs(R.CONNECT_TIMEOUT_MS));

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
    recon.restartsFromRequest += 1;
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
  if (on) recon.reconnectingShown = true;
}

// The 30 s give-up, shortened only by the developers' smoke test.
function giveUpMs(normal) {
  const dev = (view && view.dev) || {};
  return dev.giveUpMs || normal;
}

// The caller restarts on its own when the connection drops — except in the
// smoke test's variant that proves the callee's "restart" request instead.
function selfRestart() {
  const dev = (view && view.dev) || {};
  return !(view && view.role === 'caller' && dev.noSelfRestart);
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
    recon.iceRestartOffers += 1;
    await makeOffer(true).catch((err) => console.error('restart offer failed', err));
  } else if (!(view.dev && view.dev.noRestartRequest)) {
    recon.restartRequestsSent += 1;
    Call.signal('restart', {});
  }
}

function startRecovering() {
  showReconnecting(true);
  if (!timers.recover) {
    timers.recover = setTimeout(() => {
      if (!torndown) Call.failed();
    }, giveUpMs(R.RECOVER_TIMEOUT_MS));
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
    if (connectedOnce && (timers.recover || !$('reconnecting').hidden)) recon.recoveries += 1;
    recovered();
    route = (await readRoute()) || route || 'direct';
    if (!connectedOnce) {
      connectedOnce = true;
      clearTimeout(timers.connect);
      Call.connected({ route });
      sendState();
      setTimeout(prefetchSources, 1500);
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
    if (selfRestart()) timers.disconnect = setTimeout(() => signalChain.then(restart), R.DISCONNECT_GRACE_MS);
  } else if (s === 'failed') {
    if (connectedOnce) startRecovering();
    if (selfRestart()) signalChain = signalChain.then(restart);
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
  stopChecks();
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
$('hide-self').addEventListener('click', () => {
  selfHidden = true;
  renderStage();
});
$('show-self').addEventListener('click', () => {
  selfHidden = false;
  renderStage();
});
$('test-done').addEventListener('click', () => Call.close());
$('close').addEventListener('click', () => Call.close());
$('open-chat').addEventListener('click', () => Call.openChat());
$('mute').addEventListener('click', () => setMuted(!muted));
$('camera').addEventListener('click', () => setCamera(!camOn));
$('share').addEventListener('click', () => (sharing ? stopShare() : openPicker()));
$('settings-btn').addEventListener('click', () => ($('settings').hidden ? openSettings() : closeSettings()));
$('picker-close').addEventListener('click', () => ($('picker').hidden = true));
$('settings-close').addEventListener('click', closeSettings);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    $('picker').hidden = true;
    if (!$('settings').hidden) closeSettings();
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
      else {
        stopChecks();
        $('settings').hidden = true;
      }
      break;
    case 'hangup':
      hangUp();
      break;
    case 'report':
      Call.autotestReport(await autotestReport());
      break;
    case 'hide-self':
      selfHidden = command.on === true;
      renderStage();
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
    iceState: pc ? pc.iceConnectionState : null,
    routeLabel: shownRouteLabel,
    recon: { ...recon },
    picker: pickerTimings,
    selfTile: { shown: !$('self-tile').hidden, inStrip: $('self-tile').parentNode === $('strip') },
    deviceCheck: {
      open: !$('settings').hidden,
      micPeak: Math.round(check.peak * 100) / 100,
      micStatus: $('mic-status').hidden ? '' : $('mic-status').textContent,
      camPreviewWidth: $('cam-preview').hidden ? 0 : $('cam-preview').videoWidth,
      camStatus: $('cam-status').hidden ? '' : $('cam-status').textContent,
      speakers: devices.filter((d) => d.kind === 'audiooutput').length
    },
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
