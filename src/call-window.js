'use strict';

// ---------------------------------------------------------------------------
// The call window
// ---------------------------------------------------------------------------
// Owns the WebRTC connection; the main process (calls.js) owns the call's
// state and every word with the server, and tells this page what to show.
//
// One connection per person I am talking to: one in a call between two
// people, up to four in a room call (2026-12-09), where every Launcher
// connects straight to each of the others. Each connection has FIXED lanes
// made by its caller in this order: voice, camera, screen (plus one data
// channel). Turning the camera or a screen share on or off swaps what is in
// its lane (replaceTrack), so nothing is renegotiated mid-call. Mute, camera
// and share state, and an instant "bye", go over the data channel so the
// other screen changes at once.
//
// On each connection only its caller ever makes an offer: the first once the
// call is answered, and a fresh one (an ICE restart) when the connection
// drops. The callee asks for one with a "restart" signal. In a room call the
// caller of a pair is whoever joined later.
//
// Everything a person sees is put on the page with textContent.

const Call = window.acomsCall;
const R = window.acomsCallRules;
const $ = (id) => document.getElementById(id);

let view = null; // the state from the main process
// Everyone I am connected to, by identity id (makePeer, further down).
const peers = new Map();
let micTrack = null;
let camTrack = null;
let screenTrack = null;
let muted = false;
let camOn = false;
let camWanted = false;
let sharing = false;
let noMic = false;
let started = false; // the call went live in this window
let connectedOnce = false; // any connection has been up
let torndown = false;
let mediaReady = Promise.resolve(); // my microphone (and camera) are open
let reconnects = 0;
let route = null;
let devices = [];
let speakerId = '';
const timers = { stats: null, clock: null, note: null, level: null };

// A room call (several people) rather than a call with one person.
const isGroup = () => Boolean(view && view.group);
// The one connection of a call between two people.
const mainPeer = () => peers.values().next().value || null;
const NO_REMOTE = Object.freeze({ mute: false, cam: false, share: false, deaf: false });
const anyLanes = () => [...peers.values()].some((p) => p.lanes && !p.closed);
const liveNow = () => Boolean(view && (view.state === 'connecting' || view.state === 'active'));
// Something done to my lane in every connection.
function eachLanes(fn) {
  return Promise.all([...peers.values()].filter((p) => p.lanes && !p.closed).map((p) => fn(p.lanes)));
}
let selfHidden = false; // the person hid their own preview (they are still seen)
let deviceTestMode = false;
// Reconnect bookkeeping, also what the dev autopilot reports.
const recon = {
  reconnectingShown: false,
  recoveries: 0,
  restartRequestsSent: 0,
  restartsFromRequest: 0,
  iceRestartOffers: 0,
  networkRestarts: 0
};

// What the dev autopilot reports (call-autotest.js). Nothing reads it in a
// packaged build.
const seen = {
  remoteMuteOn: false,
  remoteMuteOffAfter: false,
  remoteCam: false,
  remoteShare: false,
  theyStoppedWatching: false,
  theyCameBack: false
};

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
  document.title = isGroup() ? `Call in ${name}` : `Call with ${name}`;
  document.body.classList.toggle('is-group', isGroup());
  $('remote-tile-label').textContent = name;
  setWhoName();
  renderWords();
  $('detail').textContent = view.detail || '';
  $('answer-video').hidden = false;

  if ((screen === 'connecting' || screen === 'active') && view.peerReady) {
    if (!started) startPeers();
    if (isGroup()) reconcilePeers();
  }
  if (screen === 'ended') teardown();

  // Waiting alone in a room call while it rings for the others sounds like
  // ringing out.
  const waiting = isGroup() && screen === 'active' && peers.size === 0 && (view.ringing || []).length > 0;
  if (screen === 'incoming-ringing') startTone('in');
  else if (screen === 'outgoing-ringing' || waiting) startTone('out');
  else stopTone();

  renderControls();
  renderStage();
  renderClock();
}

// The big name: the person, or the room.
function setWhoName() {
  const name = ((view && view.other && view.other.name) || 'Someone').trim();
  const first = name.split(' ')[0];
  $('name-first').textContent = first;
  $('name-rest').textContent = name.slice(first.length).trim();
}

function renderControls() {
  const mute = $('mute');
  mute.setAttribute('aria-pressed', String(muted));
  $('mute-label').textContent = muted ? 'Unmute' : 'Mute';
  mute.disabled = noMic;
  mute.title = noMic ? 'No microphone: you can still listen' : muted ? 'Unmute your microphone' : 'Mute your microphone';
  const them = R.firstName(view && view.other && view.other.name) || 'them';
  const silence = $('silence');
  // In a room call each person's tile has its own.
  silence.hidden = isGroup();
  const silenced = Boolean(!isGroup() && mainPeer() && mainPeer().silenced);
  silence.setAttribute('aria-pressed', String(silenced));
  $('silence-label').textContent = silenced ? `Unmute ${them}` : `Mute ${them}`;
  silence.title = silenced
    ? `Hear ${them} through this computer again`
    : `Turn ${them}'s sound off on this computer, for when you are in the same room. They still hear you.`;
  const cam = $('camera');
  cam.setAttribute('aria-pressed', String(camOn));
  $('camera-label').textContent = camOn ? 'Camera off' : 'Camera on';
  cam.title = camOn ? 'Turn your camera off' : 'Turn your camera on';
  const share = $('share');
  share.setAttribute('aria-pressed', String(sharing));
  $('share-label').textContent = sharing ? 'Stop sharing' : 'Share screen';
  share.title = sharing ? 'Stop sharing your screen' : 'Share a screen or a window';
  const live = liveNow();
  for (const id of ['camera', 'share']) $(id).disabled = !live || (!isGroup() && !anyLanes());
}

// The words beside the voice line: what the call is doing (Calling…, Call
// ended), else Talking while their voice is coming in.
let talking = false;
function renderWords() {
  $('words').textContent = (view && view.words) || (talking ? 'Talking' : '');
}

// Their voice as a line: how loud the sound arriving from them is, read from
// the connection (no extra audio processing). Flat when they are muted, when
// I have their sound off, and when there is no call.
function levelOf(p) {
  let level = 0;
  if (view && view.state === 'active' && p.lanes && !p.closed) {
    try {
      for (const src of p.lanes.audio.receiver.getSynchronizationSources()) level = Math.max(level, src.audioLevel || 0);
    } catch {
      level = 0;
    }
  }
  heardCheck(p, level);
  // The line stays flat for someone muted, or whose sound I have turned off.
  return p.remote.mute || p.silenced ? 0 : level;
}

// ── Is any sound getting through? ──────────────────────────────────────────
// (Dion and Warrick, 2026-12-09: one could hear, the other could not, and
// nothing said which end.) A call that connects but carries no sound one way
// is said in words on both screens: here "nothing heard from them yet", there
// "your microphone has not picked up any sound yet". Each is said once, 15
// seconds in, and only until the first sound: a person who is simply quiet
// later in the call is not a fault.
const SOUND_WAIT_MS = 15000;
const sound = { micEnergy: 0, micHeard: false, micWarned: false, sinkError: '' };

function heardCheck(p, level) {
  if (level > 0.004) {
    if (!p.heard && p.heardWarned) {
      p.heardWarned = false;
      if (!isGroup()) showNote('');
      renderStage();
    }
    p.heard = true;
    return;
  }
  if (p.heard || p.heardWarned || !p.connectedAt || p.remote.mute) return;
  if (Date.now() - p.connectedAt < SOUND_WAIT_MS) return;
  p.heardWarned = true;
  const first = R.firstName(p.name);
  if (isGroup()) renderStage();
  else showNote(`Nothing has been heard from ${first} yet. If ${first} is talking, their microphone is not picking it up: ask them to open Settings in the call and check it.`, 0);
}

// My own microphone, from what is being sent on a connection.
function micCheck(reports, peer) {
  const src = reports.find((r) => r && r.type === 'media-source' && r.kind === 'audio');
  if (src && Number.isFinite(src.totalAudioEnergy)) sound.micEnergy = Math.max(sound.micEnergy, src.totalAudioEnergy);
  if (sound.micEnergy > 1e-6) {
    if (sound.micWarned && !sound.micHeard) showNote('');
    sound.micHeard = true;
    return;
  }
  if (sound.micHeard || sound.micWarned || muted || noMic || !peer.connectedAt) return;
  if (Date.now() - peer.connectedAt < SOUND_WAIT_MS) return;
  sound.micWarned = true;
  showNote('Your microphone has not picked up any sound yet. If you have been talking, open Settings and choose another microphone.', 0);
}

function deviceLabel(kind, id) {
  const d = allDevices.find((x) => x.kind === kind && x.deviceId === (id || 'default'));
  return (d && d.label) || (id ? 'chosen device' : 'default');
}

// What the end-of-call record keeps about sound, so "could not hear" can be
// told apart afterwards: did my microphone pick anything up, did anything
// arrive from them, was it being played, and on which devices.
function soundFacts() {
  const list = [...peers.values()];
  const playing = list.filter((p) => p.audioEl && p.audioEl.srcObject);
  return {
    micHeard: sound.micHeard ? 'yes' : noMic ? 'no mic' : 'no',
    theirsHeard: list.length === 0 ? 'none' : list.every((p) => p.heard) ? 'yes' : list.some((p) => p.heard) ? 'some' : 'no',
    playing: playing.length === 0 ? 'none' : playing.every((p) => !p.audioEl.paused) ? 'yes' : 'paused',
    micLabel: micTrack ? micTrack.label || 'unnamed' : 'none',
    spkLabel: sound.sinkError ? `failed: ${sound.sinkError}` : deviceLabel('audiooutput', speakerId)
  };
}

const levelWidth = (level) => `${Math.min(100, Math.round(Math.sqrt(level) * 130))}%`;

function sampleLevel() {
  if (isGroup()) {
    // Each person's own line, on their tile.
    for (const p of peers.values()) {
      if (!p.tile) continue;
      const level = levelOf(p);
      p.tile.meter.style.width = levelWidth(level);
      const now = level > 0.02;
      if (now !== p.talking) {
        p.talking = now;
        p.tile.root.classList.toggle('gtile--talking', now);
      }
    }
    return;
  }
  const p = mainPeer();
  const level = p ? levelOf(p) : 0;
  $('level').style.width = levelWidth(level);
  const now = level > 0.02;
  if (now !== talking) {
    talking = now;
    renderWords();
  }
}

function renderStage() {
  if (isGroup()) {
    renderGroupStage();
    return;
  }
  const live = liveNow();
  const remote = mainPeer() ? mainPeer().remote : NO_REMOTE;
  $('ringing').hidden = true;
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
  $('remote-deaf').hidden = !(live && remote.deaf);
  $('remote-deaf').textContent = `${R.firstName(view && view.other && view.other.name) || 'They'} has your sound off`;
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

// Every device, INCLUDING Chromium's "default" and "communications" entries:
// they are how a change of the computer's default (a headset plugged in) is
// seen. (Until 2026-12-04 they were thrown away, so a new default was never
// picked up.) The pickers list real devices; "Computer's default" is its own
// choice and is what is used when nothing was chosen.
let allDevices = [];
const PSEUDO = new Set(['default', 'communications']);

async function refreshDevices() {
  try {
    allDevices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.deviceId);
  } catch {
    allDevices = [];
  }
  devices = allDevices.filter((d) => !PSEUDO.has(d.deviceId));
  return devices;
}

// What the computer's default microphone was when the mic was opened on it.
let micDefaultKey = null;

function saved(kind) {
  return (view && view.devices && view.devices[kind]) || null;
}

const MAC_PRIVACY = 'System Settings, Privacy & Security';
const HANDS_FREE_TIP =
  'Tip: this Bluetooth headset’s microphone makes everything sound like an old phone. For better sound, pick the computer’s own microphone in Settings and keep the headset for listening.';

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
  // On the computer's default: remember which device that was, to follow it.
  micDefaultKey = pick.id ? null : R.defaultKey(allDevices, 'audioinput');
  await eachLanes((l) => l.audio.sender.replaceTrack(micTrack).catch(() => {}));
  if (old && old !== micTrack) old.stop();
  if (pick.fellBack) showNote('Your chosen microphone is not plugged in. Using the computer’s default.');
  else if (R.isHandsFree(micTrack.label)) showNote(HANDS_FREE_TIP, 12000);
  renderControls();
}

async function setCamera(on, { useDefault = false } = {}) {
  camWanted = on;
  if (!on) {
    camOn = false;
    await eachLanes((l) => l.camera.sender.replaceTrack(null).catch(() => {}));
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
  // 720p asked for, 24 frames a second (research 2.6); the sender caps it at
  // about 1 Mbps (tuneSenders).
  const base = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } };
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
  // A face: keep it moving, let the size drop under strain.
  camTrack.contentHint = 'motion';
  camTrack.addEventListener('ended', () => deviceGone('camera'));
  $('local-cam').srcObject = new MediaStream([camTrack]);
  camOn = true;
  await eachLanes((l) => l.camera.sender.replaceTrack(camTrack).catch(() => {}));
  // Re-apply the camera's settings with the picture in the lane: settings
  // applied while the lane was empty left the encoder idle (seen 2026-12-04,
  // Electron 33: frames 0 until set again).
  await tuneSenders();
  if (old && old !== camTrack) old.stop();
  if (pick.fellBack) showNote('Your chosen camera is not plugged in. Using the computer’s default.');
  renderControls();
  renderStage();
  sendState();
}

async function applySpeaker(id) {
  speakerId = id || '';
  // The one sound element of a call between two people, and each person's in
  // a room call.
  const all = new Set([$('remote-audio'), ...[...peers.values()].map((p) => p.audioEl).filter(Boolean)]);
  for (const audio of all) {
    if (typeof audio.setSinkId !== 'function') continue;
    try {
      await audio.setSinkId(speakerId);
      sound.sinkError = '';
    } catch (err) {
      sound.sinkError = (err && err.name) || 'error';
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
  // On the computer's default, and the default changed (a headset plugged
  // in or out): follow it, as Teams does.
  else if (micTrack && micDefaultKey !== null && R.defaultKey(allDevices, 'audioinput') !== micDefaultKey) {
    showNote('The computer’s default microphone changed. Switched to it.');
    await getMic({ useDefault: true });
  }
  if (!$('settings').hidden) fillSettings();
});

// ── Settings ───────────────────────────────────────────────────────────────

function fillSelect(select, kind, currentId) {
  select.replaceChildren();
  const def = document.createElement('option');
  def.value = '';
  const sysDefault = allDevices.find((d) => d.kind === kind && d.deviceId === 'default');
  const now = sysDefault && sysDefault.label ? sysDefault.label.replace(/^Default\s*-\s*/i, '') : '';
  def.textContent = now ? `Computer’s default (${now})` : 'Computer’s default';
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
    setStatus(
      'mic-status',
      R.isHandsFree(mic.label)
        ? HANDS_FREE_TIP
        : muted
          ? 'You are muted in the call, but the bar still shows what the microphone hears.'
          : 'Speak and the bar moves.'
    );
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
  if (started && !torndown) await getMic();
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

// A shared screen is captured at most 1920x1080, 15 frames a second:
// readable text, light on the computer (research 2.5). Developers can lower
// the cap to prove it is honoured on a PC whose screens are no bigger.
function shareMax() {
  const m = /^(\d+)x(\d+)$/.exec(String((view && view.dev && view.dev.shareMax) || ''));
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1920, height: 1080 };
}

async function shareSource(id) {
  $('picker').hidden = true;
  if (!liveNow() || (!isGroup() && !anyLanes())) return;
  const ok = await Call.pickSource(id);
  if (!ok) {
    showNote('That screen or window is no longer there.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { max: shareMax().width }, height: { max: shareMax().height }, frameRate: { ideal: 15, max: 15 } },
      audio: false
    });
  } catch {
    showNote('Could not share that screen or window.');
    return;
  }
  const old = screenTrack;
  screenTrack = stream.getVideoTracks()[0];
  // Text on a shared screen should stay sharp rather than smooth.
  screenTrack.contentHint = 'detail';
  screenTrack.addEventListener('ended', () => stopShare());
  await eachLanes((l) => l.screen.sender.replaceTrack(screenTrack).catch(() => {}));
  if (old && old !== screenTrack) old.stop();
  sharing = true;
  renderControls();
  sendState();
  tuneSenders();
}

async function stopShare() {
  await eachLanes((l) => l.screen.sender.replaceTrack(null).catch(() => {}));
  if (screenTrack) screenTrack.stop();
  screenTrack = null;
  sharing = false;
  renderControls();
  sendState();
  tuneSenders();
}

// ── The connections ────────────────────────────────────────────────────────
// One per person I am talking to: a single one in a call between two people,
// up to four in a room call. Each has the same fixed lanes and its own data
// channel; my microphone, camera and screen go into every one of them.

function makePeer({ id, name, session, role }) {
  const p = {
    id,
    name: name || 'Someone',
    // Which of their joins this is (room calls). Set-up messages carry it.
    session: session || 0,
    // 'caller' makes the offers to this person; 'callee' answers them.
    role,
    pc: null,
    dc: null,
    lanes: null, // { audio, camera, screen, sound } RTCRtpTransceivers
    remote: { mute: false, cam: false, share: false, deaf: false },
    // Their sound off on this computer only (two people in one room).
    silenced: false,
    connectedOnce: false,
    closed: false,
    failed: false,
    reconnecting: false,
    chain: Promise.resolve(),
    pendingCandidates: [],
    reconnects: 0,
    lastRestartAt: 0,
    route: null,
    remoteProto: null,
    protoSent: false,
    theyWatch: { cam: true, screen: true }, // are they looking?
    talking: false,
    connectedAt: null,
    heard: false, // any sound has arrived from them
    heardWarned: false,
    timers: { connect: null, disconnect: null, recover: null, ask: null },
    audioEl: null,
    camStream: null,
    screenStream: null,
    tile: null
  };
  peers.set(id, p);
  if (isGroup()) buildTile(p);
  return p;
}

function signal(p, kind, payload) {
  Call.signal(kind, payload, isGroup() ? { id: p.id, session: p.session } : null);
}

function sendDcTo(p, msg) {
  if (p.dc && p.dc.readyState === 'open') {
    try {
      p.dc.send(JSON.stringify(msg));
    } catch {
      // closing
    }
  }
}

function sendDc(msg) {
  for (const p of peers.values()) sendDcTo(p, msg);
}

// The data channel's own little protocol. Every message is { t, ... }; the
// first "state" carries proto, so a newer Launcher knows what this one
// speaks. Unknown types and unknown keys are ignored, never an error.
//   state  { mute, cam, share, deaf, proto }  what I am sending; deaf = I have
//                                             YOUR sound off on my computer
//   watch  { cam, screen }               whether I am looking (window shown)
//   net    { level }                      my own connection: good|fair|poor
//   bye    {}                             I hung up
const PROTO = 1;

function sendState(only) {
  for (const p of only ? [only] : [...peers.values()]) {
    const msg = { t: 'state', mute: muted || noMic, cam: camOn, share: sharing, deaf: p.silenced };
    if (!p.protoSent && p.dc && p.dc.readyState === 'open') {
      msg.proto = PROTO;
      p.protoSent = true;
    }
    sendDcTo(p, msg);
  }
}

function sendWatch() {
  sendDc({ t: 'watch', cam: watching, screen: watching });
}

function wireDataChannel(p) {
  p.dc.addEventListener('open', () => {
    sendState(p);
    sendDcTo(p, { t: 'watch', cam: watching, screen: watching });
    if (net.mine) sendDcTo(p, { t: 'net', level: net.mine });
  });
  p.dc.addEventListener('message', (event) => {
    let msg = null;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || p.closed) return;
    if (msg.t === 'state') {
      if (Number.isFinite(msg.proto)) p.remoteProto = msg.proto;
      const was = p.remote.mute;
      p.remote = { mute: msg.mute === true, cam: msg.cam === true, share: msg.share === true, deaf: msg.deaf === true };
      if (p.remote.deaf) seen.remoteDeaf = true;
      if (p.remote.mute) seen.remoteMuteOn = true;
      if (was && !p.remote.mute && seen.remoteMuteOn) seen.remoteMuteOffAfter = true;
      if (p.remote.cam) seen.remoteCam = true;
      if (p.remote.share) seen.remoteShare = true;
      renderStage();
    } else if (msg.t === 'watch') {
      // They are not looking (window minimised): stop sending them pictures.
      p.theyWatch = { cam: msg.cam !== false, screen: msg.screen !== false };
      seen.theyStoppedWatching = seen.theyStoppedWatching || !p.theyWatch.cam;
      if (seen.theyStoppedWatching && p.theyWatch.cam) seen.theyCameBack = true;
      tuneSenders();
    } else if (msg.t === 'net') {
      if (['good', 'fair', 'poor'].includes(msg.level)) net.theirs = msg.level;
      renderNet();
    } else if (msg.t === 'bye') {
      if (isGroup()) {
        // One person left; the call carries on. Drop them now rather than
        // wait for the server to say so, and do not reconnect to that join.
        goneSessions.add(`${p.id}:${p.session}`);
        closePeer(p);
      }
      Call.remoteBye();
    }
  });
}

// People who said goodbye, as "id:session", until the server's list catches up.
const goneSessions = new Set();

// What I receive, kept per person and kind.
const remoteTracks = new Map(); // identityId -> { audio, camera, screen, sound }

function attachRemote(p) {
  const t = {
    audio: p.lanes.audio.receiver.track,
    camera: p.lanes.camera.receiver.track,
    screen: p.lanes.screen.receiver.track,
    sound: p.lanes.sound ? p.lanes.sound.receiver.track : null
  };
  remoteTracks.set(p.id, t);
  p.camStream = new MediaStream([t.camera]);
  p.screenStream = new MediaStream([t.screen]);
  if (!isGroup()) {
    p.audioEl = $('remote-audio');
    $('remote-cam').srcObject = p.camStream;
    $('remote-cam-small').srcObject = p.camStream;
    $('remote-screen').srcObject = p.screenStream;
  }
  p.audioEl.srcObject = new MediaStream([t.audio]);
  p.audioEl.muted = p.silenced;
  p.audioEl.play().catch(() => {});
  applySpeaker(speakerId);
  renderStage();
}

// ── A room call's tiles ────────────────────────────────────────────────────
// One per person: their camera, or their name with the line that grows as
// they talk, a few words of status, and a button to turn their sound off on
// this computer only.

const SVG_NS = 'http://www.w3.org/2000/svg';
const SOUND_ON = 'M11 5L6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14';
const SOUND_OFF = 'M11 5L6 9H2v6h4l5 4V5zM23 9l-6 6M17 9l6 6';

function tag(name, className, text) {
  const el = document.createElement(name);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function icon(d, className) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('class', className);
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  s.append(path);
  return s;
}

function buildTile(p) {
  const root = tag('div', 'gtile');
  root.dataset.id = p.id;
  const cam = tag('video', 'gtile__cam');
  cam.autoplay = true;
  cam.playsInline = true;
  cam.muted = true;
  cam.hidden = true;
  const plate = tag('div', 'gtile__plate');
  const meterBox = tag('span', 'gtile__meter');
  meterBox.setAttribute('aria-hidden', 'true');
  const meter = tag('i');
  meterBox.append(meter);
  const name = tag('div', 'gtile__name');
  const first = tag('span', 'gtile__first');
  const rest = tag('span', 'gtile__rest');
  name.append(first, rest);
  plate.append(meterBox, name);
  const label = tag('span', 'gtile__label');
  const status = tag('span', 'gtile__status');
  const btn = tag('button', 'gtile__mute');
  btn.type = 'button';
  btn.setAttribute('aria-pressed', 'false');
  btn.append(icon(SOUND_ON, 'icon-on'), icon(SOUND_OFF, 'icon-off'));
  btn.addEventListener('click', () => setSilenced(!p.silenced, p));
  const audio = tag('audio');
  audio.autoplay = true;
  root.append(cam, plate, label, status, btn, audio);
  p.tile = { root, cam, meter, first, rest, label, status, btn };
  p.audioEl = audio;
  // Before my own picture, which stays last.
  const mine = $('self-tile');
  if (mine.parentNode === $('grid')) $('grid').insertBefore(root, mine);
  else $('grid').append(root);
}

function drawTile(p) {
  const t = p.tile;
  if (!t) return;
  const showCam = Boolean(p.remote.cam && p.lanes && p.connectedOnce);
  if (showCam && t.cam.srcObject !== p.camStream) t.cam.srcObject = p.camStream;
  if (showCam && t.cam.hidden) t.cam.play().catch(() => {});
  t.cam.hidden = !showCam;
  t.root.classList.toggle('gtile--cam', showCam);
  const first = R.firstName(p.name);
  t.first.textContent = first;
  t.rest.textContent = p.name.trim().slice(first.length).trim();
  t.label.textContent = p.name;
  const words = [];
  let warn = false;
  if (!p.connectedOnce) {
    words.push(p.failed ? 'Cannot connect' : 'Connecting…');
    warn = p.failed;
  } else if (p.reconnecting) {
    words.push('Reconnecting…');
    warn = true;
  } else {
    if (p.remote.share) words.push('Sharing their screen');
    if (p.remote.mute) words.push('Muted');
    else if (p.heardWarned && !p.heard) words.push('Nothing heard from them yet');
    if (p.silenced) words.push('Sound off for you');
    if (p.remote.deaf) words.push('Has your sound off');
  }
  t.status.textContent = words.join(' · ');
  t.status.hidden = words.length === 0;
  t.status.classList.toggle('gtile__status--warn', warn);
  t.root.title = p.failed
    ? `This computer and ${first}'s could not reach each other on these networks. Still trying.`
    : '';
  t.btn.setAttribute('aria-pressed', String(p.silenced));
  t.btn.setAttribute('aria-label', p.silenced ? `Unmute ${first}` : `Mute ${first}`);
  t.btn.title = p.silenced
    ? `Hear ${first} through this computer again`
    : `Turn ${first}'s sound off on this computer, for when you are in the same room. They still hear you.`;
}

// The stage in a room call: everyone's tiles in a grid; when someone shares
// a screen it takes the stage and the tiles go in the strip beside it.
function renderGroupStage() {
  const live = Boolean(view && (view.state === 'connecting' || view.state === 'active'));
  const list = [...peers.values()];
  const sharer = live ? list.find((p) => p.remote.share && p.lanes && p.connectedOnce) || null : null;
  const screen = $('remote-screen');
  if (sharer && screen.srcObject !== sharer.screenStream) {
    screen.srcObject = sharer.screenStream;
    screen.play().catch(() => {});
  }
  screen.hidden = !sharer;
  $('remote-cam').hidden = true;
  $('remote-tile').hidden = true;

  const grid = $('grid');
  const stage = $('stage');
  const strip = $('strip');
  const moved = grid.parentNode !== (sharer ? strip : stage);
  if (moved) {
    if (sharer) strip.prepend(grid);
    else stage.insertBefore(grid, $('who'));
  }
  // My own picture is one of the tiles once anyone else is in (it never
  // covers a person); alone, it sits small in the corner as in any call.
  const selfShown = live && camOn && !selfHidden;
  const selfInGrid = list.length > 0;
  grid.hidden = !live || list.length === 0;
  grid.dataset.n = String(list.length + (selfShown && selfInGrid ? 1 : 0));
  for (const p of list) {
    drawTile(p);
    if (moved && p.tile && !p.tile.cam.hidden) p.tile.cam.play().catch(() => {});
  }
  stage.classList.toggle('stage--video', Boolean(sharer));
  stage.classList.toggle('stage--group', live && list.length > 0 && !sharer);

  const tile = $('self-tile');
  const home = selfInGrid ? grid : stage;
  if (tile.parentNode !== home || (selfInGrid && grid.lastElementChild !== tile)) {
    home.append(tile);
    $('local-cam').play().catch(() => {});
  }
  tile.classList.toggle('tile--pip', !selfInGrid);
  tile.hidden = !selfShown;
  strip.hidden = !sharer;
  $('show-self').hidden = !(live && camOn && selfHidden);
  for (const id of ['remote-muted', 'remote-deaf', 'route', 'net']) $(id).hidden = true;
  const ringing = (view && view.ringing) || [];
  $('ringing').hidden = !(live && list.length > 0 && ringing.length > 0);
  $('ringing').textContent = `Ringing ${R.peopleWords(ringing)}`;
  // The corner label over a shared screen says whose it is.
  if (sharer) {
    $('name-first').textContent = `${R.firstName(sharer.name)}'s screen`;
    $('name-rest').textContent = '';
  } else {
    setWhoName();
  }
}

// ── Sending well ───────────────────────────────────────────────────────────
// (research note 2026-12-04, sections 2.5 to 2.7)
//   voice: high priority, so it wins any fight for bandwidth
//   camera: about 1 Mbps, 24 frames a second; while I share my screen, 300
//     kbps at half size and low priority
//   screen: keep it sharp (resolution over smoothness), 2.5 Mbps, 15 frames,
//     high priority
// Lanes the other side is not looking at (window minimised) are paused.
// In a room call with three or more people everything is sent once per
// person, so the camera goes at half size and half the bitrate, and the
// screen at 1.5 Mbps.

let watching = true; // is my call window on screen (not minimised or hidden)?
let autoPausedCam = false;

async function tune(sender, edit) {
  if (!sender) return;
  try {
    const p = sender.getParameters();
    if (!p.encodings || p.encodings.length === 0) p.encodings = [{}];
    edit(p, p.encodings[0]);
    await sender.setParameters(p);
  } catch (err) {
    console.error('setParameters failed', err && err.message);
  }
}

async function tuneSenders() {
  const many = peers.size >= 2;
  for (const peer of [...peers.values()]) {
    const lanes = peer.lanes;
    if (!lanes || !peer.connectedOnce || peer.closed) continue; // encodings exist once negotiated
    await tune(lanes.audio.sender, (p, e) => {
      e.priority = 'high';
      e.networkPriority = 'high';
    });
    await tune(lanes.camera.sender, (p, e) => {
      e.active = peer.theyWatch.cam;
      if (sharing) {
        e.maxBitrate = 300000;
        e.scaleResolutionDownBy = 2;
        e.maxFramerate = 15;
        e.priority = 'low';
        e.networkPriority = 'low';
      } else {
        e.maxBitrate = many ? 500000 : 1000000;
        e.scaleResolutionDownBy = many ? 2 : 1;
        e.maxFramerate = 24;
        e.priority = 'medium';
        e.networkPriority = 'medium';
      }
    });
    await tune(lanes.screen.sender, (p, e) => {
      p.degradationPreference = 'maintain-resolution';
      e.active = peer.theyWatch.screen;
      e.maxBitrate = many ? 1500000 : 2500000;
      e.maxFramerate = 15;
      e.priority = 'high';
      e.networkPriority = 'high';
      // If the capture came in bigger than 1920 wide (the size cap not
      // honoured), scale it down here instead.
      const w = screenTrack ? screenTrack.getSettings().width || 0 : 0;
      e.scaleResolutionDownBy = w > shareMax().width ? w / shareMax().width : 1;
    });
  }
}

// Voice with RED (redundant copies, survives heavy loss) where this
// Chromium has it; never fails a call over it.
let red = 'not tried';
function preferRed(transceiver) {
  try {
    const caps = RTCRtpSender.getCapabilities && RTCRtpSender.getCapabilities('audio');
    const codecs = (caps && caps.codecs) || [];
    const reds = codecs.filter((c) => /red/i.test(c.mimeType));
    if (reds.length === 0 || typeof transceiver.setCodecPreferences !== 'function') {
      red = 'not supported';
      return;
    }
    transceiver.setCodecPreferences([...reds, ...codecs.filter((c) => !/red/i.test(c.mimeType))]);
    red = 'asked';
  } catch (err) {
    red = 'skipped';
    console.error('RED skipped', err && err.message);
  }
}

// ── Measuring the call ─────────────────────────────────────────────────────
// Taken on one connection (the first that is up). In a room call it is only
// kept for the end-of-call record: the weak-connection words and the
// automatic camera pause are for a call between two people.

const net = { mine: null, theirs: null };
let samples = [];
let lastSample = null;
let sampledPeer = null;

async function sampleQuality() {
  const peer = [...peers.values()].find((x) => x.pc && x.lanes && x.connectedOnce && !x.closed);
  if (!peer || torndown) return;
  if (sampledPeer !== peer) {
    sampledPeer = peer;
    lastSample = null;
  }
  let reports;
  try {
    reports = [...(await peer.pc.getStats()).values()];
  } catch {
    return;
  }
  const mids = { audio: peer.lanes.audio.mid, camera: peer.lanes.camera.mid, screen: peer.lanes.screen.mid };
  const sample = R.sampleFromStats(reports, lastSample, mids);
  lastSample = sample;
  samples.push(sample);
  if (samples.length > 900) samples = samples.slice(-900); // half an hour of readings
  const r = R.routeFromStats(reports);
  if (r) peer.route = r;
  if (r && r !== route) {
    route = r;
    renderStage();
  }
  if (sample.audioCodec === 'red') red = 'in use';
  micCheck(reports, peer);
  Call.stats({ route, quality: { ...R.summariseQuality(samples), ...soundFacts() } });
  if (isGroup()) return;
  // My own connection, and tell them.
  const level = R.recentLevel(samples);
  if (level && level !== net.mine) {
    net.mine = level;
    sendDc({ t: 'net', level });
  }
  renderNet();
  // A starved uplink: drop my camera, keep the voice.
  if (camOn && !autoPausedCam && R.shouldPauseCamera(samples)) {
    autoPausedCam = true;
    await setCamera(false);
    showNote('Camera paused: your connection is weak. Your voice keeps going. Turn the camera back on when it is better.', 0);
  }
}

function renderNet() {
  const el = $('net');
  if (isGroup()) {
    el.hidden = true;
    return;
  }
  const worst = [net.mine, net.theirs].includes('poor') ? 'poor' : [net.mine, net.theirs].includes('fair') ? 'fair' : null;
  const words = R.weakWords(net.mine, net.theirs, view && view.other && view.other.name);
  const live = view && view.state === 'active';
  el.hidden = !(live && worst && words);
  if (el.hidden) return;
  el.dataset.bars = String(R.bars(worst));
  $('net-words').textContent = words;
}

// The window minimised or hidden: they stop sending me pictures until I am
// back. Told by main from the window's minimise / restore / hide / show, NOT
// the page's visibilitychange: on Windows a call window merely covered by
// another window counts as hidden there, and the pictures would stop while
// the person might be about to look.
function setWatching(on) {
  if (watching === on) return;
  watching = on;
  sendWatch();
}

// The network changed (Wi-Fi to cable, back online): find a new route now
// rather than wait for the old one to be noticed dead.
function networkChanged() {
  if (!connectedOnce || torndown) return;
  recon.networkRestarts += 1;
  for (const p of peers.values()) {
    if (p.connectedOnce && !p.closed) p.chain = p.chain.then(() => restart(p));
  }
}
window.addEventListener('online', networkChanged);
if (navigator.connection && typeof navigator.connection.addEventListener === 'function') {
  navigator.connection.addEventListener('change', networkChanged);
}

async function applyLocalTracks(p) {
  if (!p.lanes || p.closed) return;
  if (micTrack) await p.lanes.audio.sender.replaceTrack(micTrack).catch(() => {});
  if (camTrack) await p.lanes.camera.sender.replaceTrack(camTrack).catch(() => {});
  if (screenTrack) await p.lanes.screen.sender.replaceTrack(screenTrack).catch(() => {});
  renderControls();
}

function desc(d) {
  return { type: d.type, sdp: d.sdp };
}

async function makeOffer(p, iceRestart) {
  if (!p.pc || p.closed || torndown) return;
  const offer = await p.pc.createOffer(iceRestart ? { iceRestart: true } : {});
  await p.pc.setLocalDescription(offer);
  signal(p, 'offer', desc(p.pc.localDescription));
}

// The call is live: open my microphone (and camera, for a video call) once,
// and in a call between two people make the one connection. A room call's
// connections come and go with who is in it (reconcilePeers).
function startPeers() {
  started = true;
  if (view.video) camWanted = true;
  mediaReady = (async () => {
    await getMic();
    if (view && view.video && !torndown) await setCamera(true);
  })().catch((err) => console.error('media failed', err));
  if (!isGroup()) {
    startPeer(makePeer({ id: (view.other && view.other.identityId) || 'peer', name: view.other && view.other.name, session: 0, role: view.role }));
  }
}

function startPeer(p) {
  const dev = view.dev || {};
  p.pc = new RTCPeerConnection({
    iceServers: Array.isArray(view.iceServers) ? view.iceServers : [],
    bundlePolicy: 'max-bundle',
    // Developers only (the smoke test): every call through the relay.
    ...(dev.forceRelay ? { iceTransportPolicy: 'relay' } : {})
  });
  // Negotiated on both sides with the same id, so neither waits for the other
  // to announce it.
  p.dc = p.pc.createDataChannel('ctl', { negotiated: true, id: 0 });
  wireDataChannel(p);
  p.pc.addEventListener('icecandidate', (event) => {
    if (event.candidate && !p.closed) signal(p, 'candidate', event.candidate.toJSON());
  });
  p.pc.addEventListener('iceconnectionstatechange', () => onIceState(p));
  p.timers.connect = setTimeout(() => {
    if (!p.connectedOnce && !p.closed && !torndown) neverConnected(p);
  }, giveUpMs(R.CONNECT_TIMEOUT_MS));

  if (p.role === 'caller') {
    p.lanes = {
      audio: p.pc.addTransceiver('audio', { direction: 'sendrecv' }),
      camera: p.pc.addTransceiver('video', { direction: 'sendrecv' }),
      screen: p.pc.addTransceiver('video', { direction: 'sendrecv' }),
      // Reserved for sharing computer sound (not built): made now, in this
      // place, so a later Launcher can use it without changing the call's
      // shape. Left empty.
      sound: p.pc.addTransceiver('audio', { direction: 'sendrecv' })
    };
    preferRed(p.lanes.audio);
    attachRemote(p);
    renderControls();
    p.chain = p.chain
      .then(async () => {
        await mediaReady;
        await applyLocalTracks(p);
        await makeOffer(p, false);
      })
      .catch((err) => console.error('offer failed', err));
  }
  // A callee's lanes come with the caller's offer.
  setUpRate();
  renderStage();
}

// Did not connect within 30 seconds. Between two people that is the call
// failing. In a room call it is one person out of several: say so on their
// tile and keep trying.
function neverConnected(p) {
  if (!isGroup()) {
    Call.failed();
    return;
  }
  p.failed = true;
  setUpRate();
  renderStage();
  if (!p.timers.ask) p.timers.ask = setInterval(() => (p.chain = p.chain.then(() => restart(p))), 8000);
}

function closePeer(p) {
  if (p.closed) return;
  p.closed = true;
  for (const key of Object.keys(p.timers)) {
    clearTimeout(p.timers[key]);
    clearInterval(p.timers[key]);
  }
  if (p.pc) {
    try {
      p.pc.close();
    } catch {
      // closed
    }
  }
  if (p.tile) p.tile.root.remove();
  if (peers.get(p.id) === p) peers.delete(p.id);
  remoteTracks.delete(p.id);
  if (p.reconnecting) setReconnecting(p, false);
  setUpRate();
  if (!torndown) {
    renderStage();
    renderControls();
    tuneSenders();
  }
}

// A room call: make a connection to everyone who is in it now, and drop the
// ones to people who have left or have joined again (a new session).
function reconcilePeers() {
  const want = new Map(((view && view.peers) || []).map((x) => [x.identityId, x]));
  for (const p of [...peers.values()]) {
    const w = want.get(p.id);
    if (!w || w.session > p.session) closePeer(p);
  }
  for (const w of want.values()) {
    const have = peers.get(w.identityId);
    if (have) {
      have.name = w.name || have.name;
      continue;
    }
    if (goneSessions.has(`${w.identityId}:${w.session}`)) continue;
    startPeer(makePeer({ id: w.identityId, name: w.name, session: w.session, role: w.offer ? 'caller' : 'callee' }));
  }
  renderStage();
}

// Which connection a set-up message is for. In a room call it names who sent
// it and which of their joins: one from an earlier join is dropped, and an
// offer from a join this window has not heard of yet makes the connection.
function peerForSignal(s) {
  if (!isGroup()) return peers.values().next().value || null;
  if (!s || typeof s.from !== 'string') return null;
  const session = Number(s.fromSession) || 0;
  let p = peers.get(s.from) || null;
  if (p && session < p.session) return null;
  if (p && session > p.session) {
    closePeer(p);
    p = null;
  }
  if (!p) {
    if (s.kind !== 'offer' || goneSessions.has(`${s.from}:${session}`)) return null;
    const known = ((view && view.peers) || []).find((x) => x.identityId === s.from);
    p = makePeer({ id: s.from, name: known ? known.name : 'Someone', session, role: 'callee' });
    startPeer(p);
  }
  return p;
}

function handleSignals(list) {
  for (const s of Array.isArray(list) ? list : []) {
    if (torndown || !started) return;
    const p = peerForSignal(s);
    if (!p) continue;
    p.chain = p.chain.then(() => handleSignal(p, s)).catch((err) => console.error('signal failed', s.kind, err));
  }
}

async function handleSignal(p, s) {
  if (!p.pc || p.closed || torndown || !s) return;
  if (s.kind === 'offer' && p.role === 'callee') {
    await p.pc.setRemoteDescription(s.payload);
    if (!p.lanes) {
      const t = p.pc.getTransceivers();
      p.lanes = { audio: t[0], camera: t[1], screen: t[2], sound: t[3] || null };
      for (const x of t.slice(0, 4)) x.direction = 'sendrecv';
      // RED on the callee's side too: after the offer, before the answer.
      preferRed(p.lanes.audio);
      attachRemote(p);
      await applyLocalTracks(p);
    }
    await flushCandidates(p);
    const answer = await p.pc.createAnswer();
    await p.pc.setLocalDescription(answer);
    signal(p, 'answer', desc(p.pc.localDescription));
  } else if (s.kind === 'answer' && p.role === 'caller') {
    if (p.pc.signalingState !== 'have-local-offer') return;
    await p.pc.setRemoteDescription(s.payload);
    await flushCandidates(p);
  } else if (s.kind === 'candidate') {
    if (!s.payload) return;
    if (!p.pc.remoteDescription) p.pendingCandidates.push(s.payload);
    else await p.pc.addIceCandidate(s.payload).catch(() => {});
  } else if (s.kind === 'restart' && p.role === 'caller') {
    recon.restartsFromRequest += 1;
    await restart(p);
  }
}

async function flushCandidates(p) {
  const list = p.pendingCandidates;
  p.pendingCandidates = [];
  for (const c of list) await p.pc.addIceCandidate(c).catch(() => {});
}

async function readRoute(p) {
  if (!p.pc) return null;
  try {
    const report = await p.pc.getStats();
    return R.routeFromStats([...report.values()]);
  } catch {
    return null;
  }
}

// "Reconnecting…": the tag in a call between two people, the tile's words in
// a room call. Main polls at the set-up rate while any connection is down.
let fastPolling = false;
function setReconnecting(p, on) {
  p.reconnecting = on;
  if (on) recon.reconnectingShown = true;
  const any = [...peers.values()].some((x) => x.reconnecting && !x.closed);
  $('reconnecting').hidden = !(any && !isGroup());
  setUpRate();
  if (isGroup() && !torndown) renderStage();
}

// Main polls at the set-up rate while set-up messages are flying: a
// connection that dropped, or (in a room call) one still being made to
// someone who has just joined.
function setUpRate() {
  const fast = [...peers.values()].some(
    (x) => !x.closed && (x.reconnecting || (isGroup() && !x.connectedOnce && !x.failed))
  );
  if (fast === fastPolling) return;
  fastPolling = fast;
  Call.stats({ reconnecting: fast });
}

// The 30 s give-up, shortened only by the developers' smoke test.
function giveUpMs(normal) {
  const dev = (view && view.dev) || {};
  return dev.giveUpMs || normal;
}

// The caller restarts on its own when the connection drops — except in the
// smoke test's variant that proves the callee's "restart" request instead.
function selfRestart(p) {
  const dev = (view && view.dev) || {};
  return !(p.role === 'caller' && dev.noSelfRestart);
}

// Try a fresh set of network routes: the caller makes a new offer, the
// callee asks the caller for one.
async function restart(p) {
  if (!p.pc || p.closed || torndown) return;
  const now = Date.now();
  if (now - p.lastRestartAt < 3000) return;
  p.lastRestartAt = now;
  if (p.role === 'caller') {
    recon.iceRestartOffers += 1;
    await makeOffer(p, true).catch((err) => console.error('restart offer failed', err));
  } else if (!(view.dev && view.dev.noRestartRequest)) {
    recon.restartRequestsSent += 1;
    signal(p, 'restart', {});
  }
}

function startRecovering(p) {
  setReconnecting(p, true);
  // Between two people, 30 seconds without getting back is the end of the
  // call. In a room call the server decides who is still in it.
  if (!p.timers.recover && !isGroup()) {
    p.timers.recover = setTimeout(() => {
      if (!torndown) Call.failed();
    }, giveUpMs(R.RECOVER_TIMEOUT_MS));
  }
  // The callee keeps asking until it is back.
  if (p.role === 'callee' && !p.timers.ask) {
    p.timers.ask = setInterval(() => (p.chain = p.chain.then(() => restart(p))), 5000);
  }
}

function recovered(p) {
  clearTimeout(p.timers.disconnect);
  p.timers.disconnect = null;
  clearTimeout(p.timers.recover);
  p.timers.recover = null;
  clearInterval(p.timers.ask);
  p.timers.ask = null;
  p.failed = false;
  setReconnecting(p, false);
}

async function onIceState(p) {
  if (!p.pc || p.closed || torndown) return;
  const s = p.pc.iceConnectionState;
  if (s === 'connected' || s === 'completed') {
    // reconnects: how many times the call dropped and came back (on either
    // side's initiative), which is what the end record counts.
    if (p.connectedOnce && (p.timers.recover || p.reconnecting)) {
      recon.recoveries += 1;
      p.reconnects += 1;
      reconnects += 1;
    }
    recovered(p);
    p.route = (await readRoute(p)) || p.route || 'direct';
    if (p.closed || torndown) return;
    if (!route || p === peers.values().next().value) route = p.route;
    if (!p.connectedOnce) {
      p.connectedOnce = true;
      p.connectedAt = Date.now();
      clearTimeout(p.timers.connect);
      if (!connectedOnce) {
        // The first connection of the call.
        connectedOnce = true;
        Call.connected({ route });
        setTimeout(prefetchSources, 1500);
        timers.stats = setInterval(sampleQuality, R.SAMPLE_MS);
        timers.level = setInterval(sampleLevel, 100);
      }
      sendState(p);
      tuneSenders();
      setUpRate();
    } else {
      Call.stats({ route, reconnects });
    }
    renderStage();
  } else if (s === 'disconnected') {
    if (!p.connectedOnce) return;
    startRecovering(p);
    clearTimeout(p.timers.disconnect);
    if (selfRestart(p)) p.timers.disconnect = setTimeout(() => (p.chain = p.chain.then(() => restart(p))), R.DISCONNECT_GRACE_MS);
  } else if (s === 'failed') {
    if (p.connectedOnce) startRecovering(p);
    if (selfRestart(p)) p.chain = p.chain.then(() => restart(p));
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
  talking = false;
  $('level').style.width = '0';
  for (const p of [...peers.values()]) closePeer(p);
  $('reconnecting').hidden = true;
  $('picker').hidden = true;
  stopChecks();
  $('settings').hidden = true;
  for (const t of [micTrack, camTrack, screenTrack]) if (t) t.stop();
  micTrack = camTrack = screenTrack = null;
  camOn = sharing = false;
  $('remote-audio').muted = false;
  $('grid').hidden = true;
  $('ringing').hidden = true;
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
$('silence').addEventListener('click', () => {
  const p = mainPeer();
  if (p) setSilenced(!p.silenced, p);
});
$('camera').addEventListener('click', () => {
  // The person's own choice ends an automatic pause.
  if (autoPausedCam && !camOn) showNote('');
  autoPausedCam = false;
  setCamera(!camOn);
});
$('share').addEventListener('click', () => {
  if (sharing) {
    stopShare();
    return;
  }
  // One screen at a time in a room call.
  const other = isGroup() ? [...peers.values()].find((p) => p.remote.share) : null;
  if (other) {
    showNote(`${R.firstName(other.name)} is sharing their screen. Ask them to stop first.`);
    return;
  }
  openPicker();
});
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

// One person's sound off or on, on this computer only. Nothing changes in
// what is sent either way; they are told, so a quiet line is not a mystery.
function setSilenced(on, p = mainPeer()) {
  if (!p || p.closed) return;
  p.silenced = on;
  if (p.audioEl) p.audioEl.muted = on;
  renderControls();
  renderStage();
  sendState(p);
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
    case 'silence':
      setSilenced(command.on === true, command.id ? peers.get(command.id) : mainPeer());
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
    case 'stop-share':
      await stopShare();
      break;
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
      try {
        const rr = await autotestReport();
        Call.autotestReport(rr);
      } catch (err) {
        Call.autotestReport({ error: String((err && err.stack) || err) });
      }
      break;
    // The laptop woke from sleep (main's powerMonitor): find a route now.
    case 'restart-now':
      networkChanged();
      break;
    // Main saw the window minimised / restored / hidden / shown.
    case 'visibility':
      setWatching(command.visible === true);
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

async function sentCodec(sender) {
  try {
    const report = await sender.getStats();
    const all = [...report.values()];
    const out = all.find((r) => r.type === 'outbound-rtp');
    const codec = out && all.find((r) => r.id === out.codecId);
    return codec ? `${codec.mimeType} pt${codec.payloadType}` : null;
  } catch {
    return null;
  }
}

async function outbound(sender) {
  try {
    const report = await sender.getStats();
    for (const r of report.values()) {
      if (r.type === 'outbound-rtp') {
        return { framesEncoded: r.framesEncoded || 0, bytesSent: r.bytesSent || 0, limitation: r.qualityLimitationReason || '', frameWidth: r.frameWidth || 0 };
      }
    }
  } catch {
    // none yet
  }
  return null;
}

async function peerReport(p) {
  const a = p.lanes ? await inbound(p.lanes.audio.receiver) : null;
  const c = p.lanes ? await inbound(p.lanes.camera.receiver) : null;
  const sc = p.lanes ? await inbound(p.lanes.screen.receiver) : null;
  return {
    id: p.id,
    session: p.session,
    role: p.role,
    connected: p.connectedOnce,
    failed: p.failed,
    route: p.route,
    iceState: p.pc ? p.pc.iceConnectionState : null,
    remote: { ...p.remote },
    silenced: p.silenced,
    audioMuted: Boolean(p.audioEl && p.audioEl.muted),
    audioBytes: a ? a.bytesReceived || 0 : 0,
    cameraFrames: c ? c.framesDecoded || 0 : 0,
    screenFrames: sc ? sc.framesDecoded || 0 : 0,
    voiceLine: p.tile ? p.tile.meter.style.width : '',
    tileWords: p.tile ? p.tile.status.textContent : '',
    tileCam: Boolean(p.tile && !p.tile.cam.hidden)
  };
}

async function autotestReport() {
  const main = mainPeer();
  const pc = main ? main.pc : null;
  const lanes = main ? main.lanes : null;
  const remote = main ? main.remote : NO_REMOTE;
  const silenced = Boolean(main && main.silenced);
  const out = {
    group: isGroup(),
    sound: { ...soundFacts(), micWarned: sound.micWarned },
    peers: await Promise.all([...peers.values()].map(peerReport)),
    grid: { shown: !$('grid').hidden, n: $('grid').dataset.n || '0', inStrip: $('grid').parentNode === $('strip') },
    screenShown: !$('remote-screen').hidden,
    connected: connectedOnce,
    route,
    reconnects,
    noMic,
    voiceLine: $('level').style.width,
    local: { muted, camOn, sharing, silenced, theirAudioMuted: $('remote-audio').muted },
    seen: { ...seen },
    remoteState: { ...remote },
    iceState: pc ? pc.iceConnectionState : null,
    routeLabel: shownRouteLabel,
    recon: { ...recon },
    lanes: pc ? pc.getTransceivers().length : 0,
    soundLane: Boolean(lanes && lanes.sound && lanes.sound.mid !== null),
    remoteProto: main ? main.remoteProto : null,
    red,
    redInAnswer: Boolean(pc && pc.currentRemoteDescription && pc.currentLocalDescription && /a=rtpmap:\d+ red\/48000/i.test((view.role === 'caller' ? pc.currentRemoteDescription : pc.currentLocalDescription).sdp)),
    watching,
    theyWatch: { ...(main ? main.theyWatch : { cam: true, screen: true }) },
    cameraSenderActive: lanes ? (lanes.camera.sender.getParameters().encodings[0] || {}).active !== false : null,
    screenSenderActive: lanes ? (lanes.screen.sender.getParameters().encodings[0] || {}).active !== false : null,
    screenCapture: screenTrack ? { width: screenTrack.getSettings().width, height: screenTrack.getSettings().height, frameRate: screenTrack.getSettings().frameRate } : null,
    shareMax: shareMax(),
    quality: R.summariseQuality(samples),
    cameraOut: lanes ? await outbound(lanes.camera.sender) : null,
    audioOutCodec: lanes ? await sentCodec(lanes.audio.sender) : null,
    net: { ...net },
    netShown: !$('net').hidden,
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
