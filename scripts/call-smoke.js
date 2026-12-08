'use strict';

// ---------------------------------------------------------------------------
// Call smoke test: two real Launchers, one PC, a fake Controller
// ---------------------------------------------------------------------------
//   node scripts/call-smoke.js                 every scenario
//   node scripts/call-smoke.js full busy       just these
//   CALL_SHOTS=C:\some\folder node scripts/call-smoke.js   screenshots there
//
// Starts the fake Controller (test/fake-controller.js) in this process, then
// for each scenario launches TWO Electron instances of this Launcher from
// source, each with its own settings folder and its own portals.json pointing
// at its own port of the fake, with Chromium's fake camera and microphone and
// the call autopilot (src/call-autotest.js) switched on. Each instance writes
// a JSON result and quits. Exits non-zero if anything failed.
//
// What this proves, and what it cannot, is in the README's Calls section.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const electronPath = require('electron');
const net = require('net');
const dgram = require('dgram');
const http = require('http');
const { startFake } = require('../test/fake-controller');

// Which server the two Launchers talk to:
//   (default)                 the fake, test/fake-controller.js, in this process
//   CALL_SERVER=controller    ACOMS.Controller's REAL call routes, run in memory
//                             by its dev server (npm run calls:dev), from
//                             CALL_SERVER_DIR (default below). The relay and
//                             reconnect scenarios need the local TURN server in
//                             the ICE list, which only the fake can be told to
//                             hand out, so they are skipped there.
const MODE = process.env.CALL_SERVER === 'controller' ? 'controller' : 'fake';
const SERVER_DIR = process.env.CALL_SERVER_DIR || 'C:\\Dev\\ACOMS.Controller-calls\\apps\\todo';
const FAKE_ONLY = ['relay', 'relay-down', 'reconnect', 'reconnect-callee'];
// The room call (three Launchers in one call) runs against the real routes
// only: the fake has no rooms.
const CONTROLLER_ONLY = ['room'];

const ROOT = path.join(__dirname, '..');
const WORK = path.join(os.tmpdir(), 'acoms-call-smoke');
const SHOTS = process.env.CALL_SHOTS || null;
const ALL = ['full', 'decline', 'cancel', 'missed', 'busy', 'relay', 'relay-down', 'reconnect', 'reconnect-callee', 'quit', 'devices', 'room'];
const TURN_USER = 'acoms-smoke';
const TURN_PASS = 'smoke-only';
let marks = null;
const RELAY_SCENARIOS = ['relay', 'relay-down', 'reconnect', 'reconnect-callee'];

// The relay listens on this PC's own network address, not 127.0.0.1:
// Chromium never sends WebRTC traffic over loopback, so a TURN server there
// is never used (tried: no relay candidates at all).
function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  throw new Error('No network address on this PC for the local relay');
}
const TURN_HOST = lanAddress();

// A local TURN server (node-turn, in its own process: scripts/turn-server.js),
// standing in for Cloudflare's relay. stop() kills it outright.
function startTurn(port) {
  const child = spawn(process.execPath, [path.join(__dirname, 'turn-server.js'), TURN_HOST, String(port), TURN_USER, TURN_PASS], {
    stdio: 'ignore'
  });
  return { stop: () => child.kill() };
}

// A UDP port with nothing on it: the relay that cannot be reached.
function freeUdpPort() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.bind(0, TURN_HOST, () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
  });
}

void net;
const PEOPLE = [
  { identityId: 'p-dion', name: 'Dion Test', port: 0, role: 'caller', key: 'a' },
  { identityId: 'p-jd', name: 'JD Test', port: 0, role: 'callee', key: 'b' },
  { identityId: 'p-third', name: 'Third Person', port: null, role: 'callee', key: 'c' }
];

function portalsFor(port) {
  return {
    chat: { portal: 'acoms-controller', sync: '/api/chat/sync' },
    portals: [
      { id: 'acoms-controller', name: 'Fake Controller', tagline: 'Call smoke test', url: `http://127.0.0.1:${port}` }
    ]
  };
}

function launch(person, scenario, port, extraEnv = {}) {
  const dir = path.join(WORK, scenario);
  fs.mkdirSync(dir, { recursive: true });
  const portals = path.join(dir, `${person.key}-portals.json`);
  fs.writeFileSync(portals, JSON.stringify(portalsFor(port), null, 2));
  const out = path.join(dir, `${person.key}-result.json`);
  fs.rmSync(out, { force: true });
  const logFile = path.join(dir, `${person.key}-electron.log`);
  const env = {
    ...process.env,
    ACOMS_LAUNCHER_USERDATA: path.join(WORK, `userdata-${person.key}`),
    ACOMS_LAUNCHER_PORTALS: portals,
    ACOMS_CALL_FAKE_MEDIA: '1',
    ACOMS_CALL_AUTOTEST: person.role,
    ACOMS_CALL_SCENARIO: scenario,
    ACOMS_CALL_AUTOTEST_OUT: out,
    ...extraEnv
  };
  delete env.ELECTRON_RUN_AS_NODE;
  if (SHOTS) env.ACOMS_CALL_SHOTS = SHOTS;
  const child = spawn(electronPath, ['.'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = fs.createWriteStream(logFile);
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const done = new Promise((resolve) => {
    const kill = setTimeout(() => {
      child.kill();
      resolve({ code: 'killed after 260 s' });
    }, 260 * 1000);
    child.on('exit', (code) => {
      clearTimeout(kill);
      resolve({ code });
    });
  });
  return { done, out, logFile };
}

function readResult(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// ── The checkpoints the two autopilots leave each other ───────────────────
// A tiny server of its own (not part of either Controller), so the two
// Launchers can say "media is flowing" or "I saw your mute" whichever server
// they talk to.
async function startMarks() {
  const marks = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/reset') marks.clear();
      if (req.method === 'POST' && req.url === '/mark') {
        try {
          marks.add(String(JSON.parse(body).name || ''));
        } catch {
          // ignore
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ marks: [...marks] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, marks, close: () => new Promise((r) => server.close(r)) };
}

// ── The server, either kind, behind one shape ──────────────────────────────
//   ports, reset(timeouts), busy(), state() -> { calls }, close()

async function startFakeServer(scenario, timeouts, iceServers) {
  const fake = await startFake({ people: PEOPLE, timeouts, iceServers });
  return {
    ports: fake.ports,
    busy: async () => fake.book.makeBusy('p-jd', 'p-third'),
    state: async () => ({ calls: [...fake.book.calls.values()].map((c) => ({ ...fake.book.publicCall(c), stats: c.stats, pinned: Boolean(c.pinned) })) }),
    close: () => fake.close()
  };
}

function httpJson(port, method, pathName, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, path: pathName, method, headers: data ? { 'Content-Type': 'application/json' } : {} },
      (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => {
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch {
            resolve({});
          }
        });
      }
    );
    req.on('error', reject);
    req.end(data || undefined);
  });
}

let controller = null; // the real routes' dev server, started once
async function startControllerServer() {
  if (controller) return controller;
  const ready = path.join(WORK, 'controller-ready.json');
  fs.rmSync(ready, { force: true });
  const log = fs.createWriteStream(path.join(WORK, 'controller-server.log'));
  const child = spawn('npm run calls:dev', {
    cwd: SERVER_DIR,
    shell: true,
    env: { ...process.env, CALLS_DEV_READY_FILE: ready, CALLS_DEV_PORTS: '47801,47802,47803', CALLS_DEV_LOG: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const until = Date.now() + 120000;
  while (!fs.existsSync(ready)) {
    if (Date.now() > until) throw new Error('the Controller calls dev server did not start in 120 s');
    await new Promise((r) => setTimeout(r, 300));
  }
  const ports = JSON.parse(fs.readFileSync(ready, 'utf8')).ports;
  controller = {
    child,
    ports,
    shutdown: async () => {
      await httpJson(ports['p-dion'], 'POST', '/__test/shutdown', {}).catch(() => {});
      setTimeout(() => child.kill(), 2000);
    }
  };
  return controller;
}

async function startControllerScenario(scenario, timeouts) {
  const c = await startControllerServer();
  const port = c.ports['p-dion'];
  await httpJson(port, 'POST', '/__test/reset', Object.keys(timeouts).length ? { timeouts } : {});
  return {
    ports: c.ports,
    busy: async () => httpJson(port, 'POST', '/__test/busy', { identityId: 'p-jd', withId: 'p-third' }),
    state: async () => httpJson(port, 'GET', '/__test/state'),
    close: async () => {}
  };
}

// ── The room call: three Launchers, the real routes only ───────────────────
async function runRoomScenario() {
  const scenario = 'room';
  const c = await startControllerServer();
  const port = c.ports['p-dion'];
  await httpJson(port, 'POST', '/__test/reset', {});
  await httpJson(port, 'POST', '/__test/room', { name: 'Fibre Crew' });
  await httpJson(Number(new URL(marks.url).port), 'POST', '/reset', {});
  const started = Date.now();
  const seats = [
    { ...PEOPLE[0], key: 'a', role: 'caller' },
    { ...PEOPLE[1], key: 'b', role: 'callee' },
    { ...PEOPLE[2], key: 'c', role: 'callee' }
  ];
  const runs = [];
  for (const s of seats) {
    runs.push(launch(s, scenario, c.ports[s.identityId], { ACOMS_CALL_MARKS_URL: marks.url, ACOMS_CALL_SEAT: s.key }));
    await new Promise((r) => setTimeout(r, 1500));
  }
  const exits = await Promise.all(runs.map((r) => r.done));
  const results = runs.map((r) => readResult(r.out));
  const state = await httpJson(port, 'GET', '/__test/state');
  const call = (state.roomCalls || [])[0];
  const stats = call ? Object.values(call.stats || {}) : [];
  const checks = {
    oneRoomCall: (state.roomCalls || []).length === 1,
    serverEnded: Boolean(call && call.status === 'ended' && call.endReason === 'hangup'),
    serverStatsAllThree: stats.length === 3 && stats.every((x) => x && x.connected === true),
    oneLineInTheRoom: (state.messages || []).filter((m) => m.kind === 'call').length === 1
  };
  const ok = results.every((r) => r && r.ok) && Object.values(checks).every((v) => v === true);
  return {
    scenario,
    ok,
    seconds: Math.round((Date.now() - started) / 1000),
    exit: exits.map((e) => e.code),
    caller: results[0],
    callee: results[1],
    third: results[2],
    server: call ? [{ id: call.id, endReason: call.endReason, stats: call.stats }] : [],
    checks,
    events: [],
    logs: runs.map((r) => r.logFile)
  };
}

async function runScenario(scenario) {
  if (scenario === 'room') return runRoomScenario();
  // A fresh fake per scenario. The missed call uses a short ring so the test
  // does not sit through 45 seconds of it.
  const timeouts = scenario === 'missed' ? { ringMs: 8000 } : {};
  let turn = null;
  let turnPort = null;
  let iceServers = [];
  const env = { a: {}, b: {} };
  if (RELAY_SCENARIOS.includes(scenario)) {
    turnPort = await freeUdpPort();
    if (scenario !== 'relay-down') turn = startTurn(turnPort);
    iceServers = [{ urls: [`turn:${TURN_HOST}:${turnPort}?transport=udp`], username: TURN_USER, credential: TURN_PASS }];
    for (const k of ['a', 'b']) env[k].ACOMS_CALL_FORCE_RELAY = '1';
  }
  if (scenario === 'relay-down') for (const k of ['a', 'b']) env[k].ACOMS_CALL_GIVE_UP_MS = '8000';
  // Each reconnect variant proves one path alone: "reconnect" the caller
  // restarting by itself (the callee does not ask); "reconnect-callee" the
  // callee's request (the caller does not restart by itself).
  if (scenario === 'reconnect') env.b.ACOMS_CALL_NO_RESTART_REQUEST = '1';
  // No screen on this PC is bigger than 1920x1080, so the share cap is proven
  // with a lower one: what the callee receives must be no bigger.
  if (scenario === 'full') env.a.ACOMS_CALL_SHARE_MAX = '1280x720';
  if (scenario === 'reconnect-callee') env.a.ACOMS_CALL_NO_SELF_RESTART = '1';

  const server =
    MODE === 'controller' ? await startControllerScenario(scenario, timeouts) : await startFakeServer(scenario, timeouts, iceServers);
  if (scenario === 'busy') await server.busy();
  await httpJson(Number(new URL(marks.url).port), 'POST', '/reset', {});
  for (const k of ['a', 'b']) env[k].ACOMS_CALL_MARKS_URL = marks.url;
  const started = Date.now();
  const events = [];
  let cutter = null;
  try {
    const a = launch(PEOPLE[0], scenario, server.ports['p-dion'], env.a);
    // The callee a moment later, so the two windows do not open on top of
    // each other at exactly the same time.
    await new Promise((r) => setTimeout(r, 1500));
    const b = launch(PEOPLE[1], scenario, server.ports['p-jd'], env.b);

    if (scenario === 'reconnect' || scenario === 'reconnect-callee') {
      // Once both say media is flowing: stop the relay, wait, start a fresh
      // one on the same port. Every relayed route is gone with it.
      cutter = (async () => {
        const until = Date.now() + 120000;
        while (Date.now() < until && !(marks.marks.has('caller-media-flowing') && marks.marks.has('callee-media-flowing'))) {
          await new Promise((r) => setTimeout(r, 200));
        }
        if (!marks.marks.has('caller-media-flowing')) return;
        turn.stop();
        events.push(`${((Date.now() - started) / 1000).toFixed(1)}s relay stopped`);
        await new Promise((r) => setTimeout(r, 8000));
        turn = startTurn(turnPort);
        events.push(`${((Date.now() - started) / 1000).toFixed(1)}s relay started again (fresh, no allocations)`);
      })();
    }

    const [ea, eb] = await Promise.all([a.done, b.done]);
    if (cutter) await cutter;
    const ra = readResult(a.out);
    const rb = readResult(b.out);
    const serverCalls = ((await server.state()).calls || []).filter((c) => !c.pinned);
    const serverView = serverCalls.map((c) => ({ id: c.id, video: c.video, endReason: c.endReason, stats: c.stats }));
    const c = serverCalls[0];
    const stats = c ? Object.values(c.stats) : [];
    const checks = {};
    if (['full', 'relay', 'reconnect', 'reconnect-callee'].includes(scenario)) {
      const wantRoute = scenario === 'full' ? ['direct', 'relay'] : ['relay'];
      checks.serverEndReason = Boolean(c && c.endReason === 'hangup');
      checks.serverStatsBothSides = stats.length === 2 && stats.every((x) => x && x.connected === true && wantRoute.includes(x.route));
      checks.serverHasQuality = stats.length === 2 && stats.every((x) => x.quality && Object.keys(x.quality).length <= 20 && Number.isFinite(x.quality.rttMsAvg));
    }
    if (scenario.startsWith('reconnect')) checks.serverReconnectsCounted = stats.length === 2 && stats.every((x) => x.reconnects > 0);
    if (scenario === 'relay-down') {
      checks.serverEndReasonFailed = Boolean(c && c.endReason === 'failed');
      checks.serverStatsNotConnected = stats.length >= 1 && stats.every((x) => x.connected === false && x.route === null);
    }
    if (scenario === 'quit') {
      const callerStats = c && c.stats[c.callerDevice];
      checks.serverEndedByQuit = Boolean(c && c.endReason === 'hangup');
      checks.serverHasQuittersStats = Boolean(callerStats && callerStats.connected === true);
      checks.quitterExitedCleanly = ea.code === 0;
    }
    const ok = Boolean(ra && ra.ok) && Boolean(rb && rb.ok) && Object.values(checks).every((v) => v === true);
    return { scenario, ok, seconds: Math.round((Date.now() - started) / 1000), exit: [ea.code, eb.code], caller: ra, callee: rb, server: serverView, checks, events, logs: [a.logFile, b.logFile] };
  } finally {
    if (turn) turn.stop();
    await server.close();
  }
}

function line(r) {
  const mark = r.ok ? 'PASS' : 'FAIL';
  const parts = [];
  const sides = r.scenario === 'room' ? [['seat a', r.caller], ['seat b', r.callee], ['seat c', r.third]] : [['caller', r.caller], ['callee', r.callee]];
  for (const [who, res] of sides) {
    if (!res) {
      parts.push(`${who}: NO RESULT`);
      continue;
    }
    const failed = Object.entries(res.checks).filter(([, v]) => v !== true).map(([k]) => k);
    parts.push(
      `${who}: ${res.ok ? 'ok' : 'FAILED'} [${Object.entries(res.checks)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')}]${failed.length ? ` failed: ${failed.join(', ')}` : ''}${res.errors.length ? ` errors: ${res.errors.join(' | ')}` : ''}`
    );
  }
  if (Object.keys(r.checks).length) parts.push(`server: [${Object.entries(r.checks).map(([k, v]) => `${k}=${v}`).join(', ')}]`);
  return `${mark} ${r.scenario} (${r.seconds}s)\n  ${parts.join('\n  ')}`;
}

async function main() {
  const wanted = process.argv.slice(2).filter((s) => ALL.includes(s));
  let scenarios = wanted.length ? wanted : ALL;
  if (MODE === 'controller') scenarios = scenarios.filter((s) => !FAKE_ONLY.includes(s));
  else scenarios = scenarios.filter((s) => !CONTROLLER_ONLY.includes(s));
  fs.mkdirSync(WORK, { recursive: true });
  console.log(
    `Call smoke test against ${MODE === 'controller' ? `the REAL Controller routes (${SERVER_DIR})` : 'the fake Controller'}: ${scenarios.join(', ')}  (work folder ${WORK})`
  );
  marks = await startMarks();
  const results = [];
  for (const s of scenarios) {
    const r = await runScenario(s);
    results.push(r);
    console.log(line(r));
    if (s === 'full') {
      const c = r.caller && r.caller.report;
      const e = r.callee && r.callee.report;
      if (c && e) {
        console.log(
          `  numbers: route ${c.route}; caller got audio ${c.audio.bytesReceived} bytes, camera ${c.camera.framesDecoded} frames (${c.camera.width}x${c.camera.height}); ` +
            `callee got audio ${e.audio.bytesReceived} bytes, camera ${e.camera.framesDecoded} frames, screen ${e.screen.framesDecoded} frames (${e.screen.width}x${e.screen.height}); connected ${r.caller.connectMs} ms after the caller started ringing (the callee's autopilot waits 1.2 s to answer)`
        );
        console.log(`  server stats: ${JSON.stringify(r.server[0] && r.server[0].stats)}`);
      }
    }
    if (s === 'full' && r.caller && r.caller.picker) console.log(`  share picker on this PC (ms after opening): ${JSON.stringify(r.caller.picker)}`);
    if (s === 'full' && r.caller && r.caller.quality) {
      console.log(`  caller quality summary: ${JSON.stringify(r.caller.quality)}`);
      console.log(`  RED: ${r.caller.red}; caller's screen capture ${JSON.stringify(r.caller.screenCapture)}; callee received ${JSON.stringify(r.callee && r.callee.screenFrame)}`);
    }
    if (r.events.length) console.log(`  ${r.events.join('; ')}`);
    if (s.startsWith('reconnect') || s === 'relay') {
      for (const [who, res] of [['caller', r.caller], ['callee', r.callee]]) {
        const rep = res && res.report;
        if (rep) console.log(`  ${who}: route ${rep.route}, label "${rep.routeLabel}", reconnects ${rep.reconnects}, recon ${JSON.stringify(rep.recon)}${res.before ? `, camera frames ${res.before.camera} before the cut -> ${res.after.camera} after` : ''}`);
      }
      console.log(`  server stats: ${JSON.stringify(r.server[0] && r.server[0].stats)}`);
    }
    if (s === 'relay-down') {
      console.log(`  gave up after: caller ${r.caller && r.caller.giveUpAfterMs} ms, callee ${r.callee && r.callee.giveUpAfterMs} ms (give-up shortened to 8 s); server: ${JSON.stringify(r.server[0])}`);
    }
    if (s === 'quit') console.log(`  callee told the call ended ${r.callee && r.callee.endedAfterMs} ms after waiting; server: ${JSON.stringify(r.server[0] && { endReason: r.server[0].endReason, stats: r.server[0].stats })}`);
    if (s === 'devices') console.log(`  device check: ${JSON.stringify(r.caller && r.caller.report)}`);
    if (!r.ok) console.log(`  logs: ${r.logs.join(' , ')}`);
  }
  await marks.close();
  if (controller) await controller.shutdown();
  fs.writeFileSync(path.join(WORK, `summary-${MODE}.json`), JSON.stringify(results, null, 2));
  const shots = results.flatMap((r) => [...((r.caller && r.caller.shots) || []), ...((r.callee && r.callee.shots) || []), ...((r.third && r.third.shots) || [])]);
  if (shots.length) console.log(`Screenshots:\n  ${shots.join('\n  ')}`);
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `FAILED: ${failed.map((r) => r.scenario).join(', ')}` : `ALL PASSED (${results.length} scenarios)`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  // Never leave the Controller dev server holding its ports.
  if (controller) await controller.shutdown().catch(() => {});
  process.exit(1);
});
