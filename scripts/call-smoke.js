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
const { startFake } = require('../test/fake-controller');

const ROOT = path.join(__dirname, '..');
const WORK = path.join(os.tmpdir(), 'acoms-call-smoke');
const SHOTS = process.env.CALL_SHOTS || null;
const ALL = ['full', 'decline', 'cancel', 'missed', 'busy'];
const PEOPLE = [
  { identityId: 'p-dion', name: 'Dion Test', port: 0, role: 'caller', key: 'a' },
  { identityId: 'p-jd', name: 'JD Test', port: 0, role: 'callee', key: 'b' },
  { identityId: 'p-third', name: 'Third Person', port: null }
];

function portalsFor(port) {
  return {
    chat: { portal: 'acoms-controller', sync: '/api/chat/sync' },
    portals: [
      { id: 'acoms-controller', name: 'Fake Controller', tagline: 'Call smoke test', url: `http://127.0.0.1:${port}` }
    ]
  };
}

function launch(person, scenario, port) {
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
    ACOMS_CALL_AUTOTEST_OUT: out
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
      resolve({ code: 'killed after 180 s' });
    }, 180 * 1000);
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

async function runScenario(scenario) {
  // A fresh fake per scenario. The missed call uses a short ring so the test
  // does not sit through 45 seconds of it.
  const timeouts = scenario === 'missed' ? { ringMs: 8000 } : {};
  const fake = await startFake({ people: PEOPLE, timeouts });
  if (scenario === 'busy') fake.book.makeBusy('p-jd', 'p-third');
  const started = Date.now();
  try {
    const a = launch(PEOPLE[0], scenario, fake.ports['p-dion']);
    // The callee a moment later, so the two windows do not open on top of
    // each other at exactly the same time.
    await new Promise((r) => setTimeout(r, 1500));
    const b = launch(PEOPLE[1], scenario, fake.ports['p-jd']);
    const [ea, eb] = await Promise.all([a.done, b.done]);
    const ra = readResult(a.out);
    const rb = readResult(b.out);
    const serverCalls = [...fake.book.calls.values()].filter((c) => !c.pinned);
    const server = serverCalls.map((c) => ({
      id: c.id,
      video: c.video,
      endReason: c.endReason,
      stats: c.stats
    }));
    const checks = {};
    if (scenario === 'full') {
      const c = serverCalls[0];
      const stats = c ? Object.values(c.stats) : [];
      checks.serverEndReason = Boolean(c && c.endReason === 'hangup');
      checks.serverStatsBothSides = stats.length === 2 && stats.every((s) => s && s.connected === true && (s.route === 'direct' || s.route === 'relay'));
    }
    const ok =
      Boolean(ra && ra.ok) && Boolean(rb && rb.ok) && Object.values(checks).every((v) => v === true);
    return { scenario, ok, seconds: Math.round((Date.now() - started) / 1000), exit: [ea.code, eb.code], caller: ra, callee: rb, server, checks, logs: [a.logFile, b.logFile] };
  } finally {
    await fake.close();
  }
}

function line(r) {
  const mark = r.ok ? 'PASS' : 'FAIL';
  const parts = [];
  for (const [who, res] of [['caller', r.caller], ['callee', r.callee]]) {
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
  const scenarios = wanted.length ? wanted : ALL;
  fs.mkdirSync(WORK, { recursive: true });
  console.log(`Call smoke test: ${scenarios.join(', ')}  (work folder ${WORK})`);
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
    if (!r.ok) console.log(`  logs: ${r.logs.join(' , ')}`);
  }
  fs.writeFileSync(path.join(WORK, 'summary.json'), JSON.stringify(results, null, 2));
  const shots = results.flatMap((r) => [...((r.caller && r.caller.shots) || []), ...((r.callee && r.callee.shots) || [])]);
  if (shots.length) console.log(`Screenshots:\n  ${shots.join('\n  ')}`);
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `FAILED: ${failed.map((r) => r.scenario).join(', ')}` : `ALL PASSED (${results.length} scenarios)`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
