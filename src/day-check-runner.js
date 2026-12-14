'use strict';

// ---------------------------------------------------------------------------
// Starting the morning day-check run on this computer
// ---------------------------------------------------------------------------
// This is the only place the Launcher starts a program of its own on the
// computer. Exactly what it does:
//
//   WHAT  It runs `node <brain>\scripts\day-check-run.js --from-launcher`,
//         where <brain> is a master-brain folder on this PC. That script makes
//         the day's list and stores it in ACOMS.Controller (the Today tab).
//
//   WHEN  Only when Controller's GET /api/launcher/day-check answers
//         `shouldRun: true` (today's list is wanted and not made yet), and
//         never twice within 30 minutes on this PC: the last start, or the
//         last failed start, is remembered in launcher-state.json. The poll
//         is also made about 20 seconds after the app starts and after the PC
//         wakes, so a PC that was off at 6am catches up when it comes on.
//
//   GUARDS
//     - Nothing happens unless the file <home>/.acoms/day-check.json exists
//       and reads { "brain": "<absolute path to a master-brain folder>" }, and
//       <brain>/scripts/day-check-run.js exists. Most PCs have no such file:
//       for them this module only looks at Controller's yes/no and, on a yes,
//       checks one file is missing. Delete the file to switch the run off.
//     - The command is fixed: node found on PATH, the script path built from
//       that local file, and one fixed argument. Nothing Controller sends goes
//       into the command; Controller's answer only says "now". No shell is
//       used (spawn with an argument array).
//     - The program runs detached and hidden (no window); the Launcher does
//       not wait for it. Controller says whether the run finished.
//     - Its output is appended to day-check-run.log in the Launcher's own
//       settings folder, cut back to its newest part once it passes about
//       1 MB, before a start.

const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const rules = require('./day-check-runner-rules');
const store = require('./store');

const CONFIG_FILE = path.join(os.homedir(), '.acoms', 'day-check.json');

function logPath() {
  return path.join(app.getPath('userData'), 'day-check-run.log');
}

function fileExists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// { brain, script } when this PC is set up to run the list, otherwise null.
function readConfig() {
  if (!fileExists(CONFIG_FILE)) return null;
  try {
    const brain = rules.parseConfig(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (!brain) return null;
    const script = rules.scriptPath(brain);
    if (!fileExists(script)) return null;
    return { brain, script };
  } catch {
    return null;
  }
}

function appendLog(line) {
  try {
    fs.appendFileSync(logPath(), `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch {
    // A log that cannot be written must not stop anything.
  }
}

// Keep the log near 1 MB at most: its newest part survives.
function trimLog() {
  const file = logPath();
  try {
    const size = fs.statSync(file).size;
    const cut = rules.logTrim(size);
    if (!cut) return;
    const fd = fs.openSync(file, 'r');
    let tail;
    try {
      tail = Buffer.alloc(size - cut.keepFrom);
      fs.readSync(fd, tail, 0, tail.length, cut.keepFrom);
    } finally {
      fs.closeSync(fd);
    }
    fs.writeFileSync(file, Buffer.concat([Buffer.from('[log cut back]\n'), tail]));
  } catch {
    // No log yet, or it could not be read: leave it.
  }
}

// Called after every successful day-check poll. Returns true when a run was
// started. Cheap and silent on a PC without the config file.
function maybeStart(data) {
  if (!data || data.enabled !== true || data.shouldRun !== true) return false;
  const cfg = readConfig();
  const now = Date.now();
  if (!rules.shouldStart({ shouldRun: true, configured: Boolean(cfg), lastStartAt: store.getDayCheckRunAt(), now })) {
    return false;
  }
  // Remembered before the start, so a failure also waits 30 minutes.
  store.setDayCheckRunAt(now);
  trimLog();

  const node = rules.findNode(process.env.PATH || '', process.platform, fileExists);
  if (!node) {
    appendLog('Could not start the day-check run: node was not found on PATH. Trying again in 30 minutes at the earliest.');
    return false;
  }

  const args = rules.runArgs(cfg.brain);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  let fd = null;
  try {
    fd = fs.openSync(logPath(), 'a');
    fs.writeSync(fd, `${new Date().toISOString()} Starting: ${node} ${args.join(' ')} (in ${cfg.brain})\n`);
    const child = spawn(node, args, {
      cwd: cfg.brain,
      detached: true,
      windowsHide: true,
      shell: false,
      env,
      stdio: ['ignore', fd, fd]
    });
    child.on('error', (err) => appendLog(`The day-check run failed to start: ${err.message}`));
    child.unref();
    return true;
  } catch (err) {
    appendLog(`The day-check run failed to start: ${err.message}`);
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

module.exports = { maybeStart, CONFIG_FILE };
