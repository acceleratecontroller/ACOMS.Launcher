'use strict';

// Pure: the rules of day-check-runner.js (starting the morning day-check run
// on this computer). Kept free of Electron, the file system and the clock so
// each rule can be tested on its own. See day-check-runner.js for what runs
// and why.

const path = require('path');

/** No sooner than this after the last start (or failed start) on this PC. */
const MIN_GAP_MS = 30 * 60 * 1000;
/** The log is cut back before a start once it is over this. */
const LOG_MAX_BYTES = 1024 * 1024;
/** What is kept of the log when it is cut: its newest part. */
const LOG_KEEP_BYTES = 256 * 1024;

const SCRIPT_PARTS = ['scripts', 'day-check-run.js'];
const ARG = '--from-launcher';

function pathFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * The brain folder named by ~/.acoms/day-check.json, or null.
 * The file must be JSON of the shape { "brain": "<absolute path>" }.
 */
function parseConfig(text, platform = process.platform) {
  let json;
  try {
    json = JSON.parse(String(text));
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const brain = json.brain;
  if (typeof brain !== 'string' || !brain.trim()) return null;
  const p = pathFor(platform);
  if (!p.isAbsolute(brain)) return null;
  return p.normalize(brain);
}

/** <brain>/scripts/day-check-run.js */
function scriptPath(brain, platform = process.platform) {
  return pathFor(platform).join(brain, ...SCRIPT_PARTS);
}

/** The argument array for node. Fixed: nothing from the network goes in. */
function runArgs(brain, platform = process.platform) {
  return [scriptPath(brain, platform), ARG];
}

/**
 * Should a run be started now?
 *   shouldRun   - Controller says today's run is wanted
 *   configured  - this PC has a valid config file and the script exists
 *   lastStartAt - epoch ms of this PC's last start or failed start, or null
 */
function shouldStart({ shouldRun, configured, lastStartAt, now, minGapMs = MIN_GAP_MS }) {
  if (shouldRun !== true || configured !== true) return false;
  if (Number.isFinite(lastStartAt) && lastStartAt <= now && now - lastStartAt < minGapMs) return false;
  return true;
}

/**
 * The node executable on PATH, or null. `exists(file)` says whether a file is
 * there (injected so this stays pure).
 */
function findNode(envPath, platform, exists) {
  if (typeof envPath !== 'string' || !envPath) return null;
  const p = pathFor(platform);
  const sep = platform === 'win32' ? ';' : ':';
  const name = platform === 'win32' ? 'node.exe' : 'node';
  for (const raw of envPath.split(sep)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !p.isAbsolute(dir)) continue; // a relative PATH entry is not trusted
    const file = p.join(dir, name);
    if (exists(file)) return file;
  }
  return null;
}

/** How much of the log to keep before a start: null = leave it alone. */
function logTrim(size, { max = LOG_MAX_BYTES, keep = LOG_KEEP_BYTES } = {}) {
  if (!Number.isFinite(size) || size <= max) return null;
  return { keepFrom: Math.max(0, size - keep) };
}

module.exports = {
  MIN_GAP_MS,
  LOG_MAX_BYTES,
  LOG_KEEP_BYTES,
  ARG,
  parseConfig,
  scriptPath,
  runArgs,
  shouldStart,
  findNode,
  logTrim
};
