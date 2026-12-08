'use strict';

// Start-up check, developers only: runs the Launcher from source against the
// fake Controller, opens every kind of window (src/dev-startup-check.js),
// screenshots each, and prints any console warning or error.
//   node scripts/startup-check.js [folder for the screenshots]

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const electronPath = require('electron');
const { startFake } = require('../test/fake-controller');

async function main() {
  const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'acoms-startup-check'));
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const fake = await startFake({
    people: [
      { identityId: 'p-dion', name: 'Dion Test', port: 0 },
      { identityId: 'p-jd', name: 'JD Test', port: 0 }
    ]
  });
  // Someone else on chat, so the list is not empty.
  fake.book.sync('p-jd', { calls: true, appVersion: '1.0.57' });
  const port = fake.ports['p-dion'];
  const portals = path.join(out, 'portals.json');
  fs.writeFileSync(
    portals,
    JSON.stringify(
      {
        chat: { portal: 'acoms-controller', sync: '/api/chat/sync' },
        tasks: { portal: 'acoms-controller', sync: '/api/tasks/sync?streams=1' },
        leave: { portal: 'acoms-controller', feed: '/api/launcher/leave', act: '/api/leave-requests', calendar: '/api/launcher/calendar' },
        portals: [{ id: 'acoms-controller', name: 'Fake Controller', tagline: 'Start-up check', url: `http://127.0.0.1:${port}` }]
      },
      null,
      2
    )
  );
  const env = {
    ...process.env,
    ACOMS_LAUNCHER_USERDATA: path.join(out, 'userdata'),
    ACOMS_LAUNCHER_PORTALS: portals,
    ACOMS_LAUNCHER_STARTUP_CHECK: out,
    ACOMS_CALL_FAKE_MEDIA: '1',
    ELECTRON_ENABLE_LOGGING: '1'
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const log = fs.createWriteStream(path.join(out, 'electron.log'));
  const child = spawn(electronPath, ['.'], { cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const code = await new Promise((resolve) => {
    const kill = setTimeout(() => child.kill(), 120000);
    child.on('exit', (c) => {
      clearTimeout(kill);
      resolve(c);
    });
  });
  await fake.close();
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  console.log(`Electron ${report.electron} (Chromium ${report.chrome}), exit ${code}`);
  for (const w of report.windows) console.log(`  ${w.name}: "${w.title}" ${w.size.join('x')}  ${w.file}`);
  console.log(`Main-process warnings: ${report.main.length ? `\n  ${report.main.join('\n  ')}` : 'none'}`);
  console.log(`Window console warnings/errors: ${report.console.length ? `\n  ${report.console.join('\n  ')}` : 'none'}`);
  console.log(`Errors: ${report.errors.length ? `\n  ${report.errors.join('\n  ')}` : 'none'}`);
  const logText = fs.readFileSync(path.join(out, 'electron.log'), 'utf8');
  const deprecations = logText.split(/\r?\n/).filter((l) => /deprecat/i.test(l));
  console.log(`Deprecation lines in the Electron log: ${deprecations.length ? `\n  ${deprecations.join('\n  ')}` : 'none'}`);
  process.exit(report.errors.length || report.windows.length < 7 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
