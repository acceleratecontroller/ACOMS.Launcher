'use strict';

// ---------------------------------------------------------------------------
// Today (the day check)
// ---------------------------------------------------------------------------
// The morning "day check" list, shown as the first tab of the Tasks window.
// ACOMS.Controller stores the list (GET /api/launcher/day-check); this module
// polls it, keeps it in memory for the window, sends the row actions back
// (POST /api/launcher/day-check/items/:id), raises one "Today's list is ready"
// card a day, and hands Controller's "run it now" to day-check-runner.js.
//
// It rides tasks.js: the same Controller, the same signed-in session (tasks.js
// passes its request function in), the same window, the same actionError.
// Nothing of the list is written to disk; only the last day announced and the
// last run start are kept (store.js).
//
// A Controller without the route (404 / 405), or one that answers
// `enabled: false`, means no Today tab and nothing else happens.

const rules = require('./today-rules');
const store = require('./store');
const popup = require('./popup');
const runner = require('./day-check-runner');

const DEFAULT_PATH = '/api/launcher/day-check';
// After the app starts and after the PC wakes: a PC that was off at 6am
// catches up when it comes on.
const CATCH_UP_DELAY_MS = 20 * 1000;

// status:
//   idle        - not asked yet
//   ok          - a switched-on list
//   disabled    - Controller answered enabled: false
//   unavailable - Controller has no such route (404 / 405)
//   signIn      - the Controller session has run out
//   error       - unreachable or a bad answer
//   off         - no Controller configured, or switched off in portals.json
let status = 'idle';
let errorMessage = '';
let data = null; // what Controller last said (parsed), when switched on
let view = null; // the same, plus any change still on its way
let pending = 0;

let request = null;
let path = DEFAULT_PATH;
let portalId = null;
let emit = () => {};
let openToday = () => {};

let windowOpen = false;
let timer = null;
let resumeTimer = null;
let polling = false;
let pollAgain = false;

function snapshot() {
  return {
    status,
    errorMessage,
    // The tab shows only for a switched-on list. A failed refresh keeps the
    // last list on screen (and says so).
    enabled: Boolean(view && view.enabled),
    data: view && view.enabled ? view : null
  };
}

function schedule(delay) {
  clearTimeout(timer);
  if (status === 'off') return;
  timer = setTimeout(poll, delay ?? rules.pollIntervalMs({ windowOpen, status }));
}

function itemsPath(id) {
  return `${path.split('?')[0].replace(/\/$/, '')}/items/${encodeURIComponent(String(id))}`;
}

async function poll() {
  if (!request) return;
  if (polling) {
    pollAgain = true;
    return;
  }
  polling = true;
  try {
    const res = await request(path);
    if (!res.ok) {
      if (res.state === 'error' && (res.httpStatus === 404 || res.httpStatus === 405)) {
        status = 'unavailable';
        data = null;
        view = null;
      } else if (res.state === 'error' && res.httpStatus === 403) {
        status = 'signIn';
      } else {
        status = res.state || 'error';
      }
      errorMessage = res.message || '';
      emit();
      return;
    }
    const parsed = rules.parseDayCheck(res.data);
    errorMessage = '';
    if (!parsed.enabled) {
      status = 'disabled';
      data = null;
      view = null;
      emit();
      return;
    }
    status = 'ok';
    data = parsed;
    if (pending === 0) view = data;
    emit();
    announce();
    try {
      runner.maybeStart(data);
    } catch (err) {
      console.error('day-check runner failed:', err.message);
    }
  } finally {
    polling = false;
    const again = pollAgain;
    pollAgain = false;
    schedule(again ? 0 : undefined);
  }
}

function pollNow() {
  schedule(0);
}

// One card a day when today's list is ready (today-rules.readyDecision).
// Muted Controller or quiet hours postpone it to a later poll, never drop it.
function announce() {
  const quiet = (portalId && store.isMuted(portalId)) || store.inQuietHours();
  const d = rules.readyDecision({ data, lastAnnounced: store.getDayCheckAnnounced(), quiet });
  if (d.record) store.setDayCheckAnnounced(d.record);
  if (!d.show) return;
  popup.show({
    kind: 'reminder',
    label: d.card.label,
    title: d.card.title,
    body: d.card.body,
    sticky: true,
    key: 'today-ready',
    onClick: () => openToday()
  });
}

// A row action from the window. Returns { ok, data?, error?, state? };
// tasks.js turns a failure into the window's actionError.
async function act(action) {
  const body = rules.actionBody(action);
  if (!body || !request) return { ok: false, error: 'That cannot be done here' };

  pending += 1;
  view = rules.applyOptimistic(view, action);
  emit();

  const res = await request(itemsPath(action.id), { method: 'POST', body });

  pending -= 1;
  if (!res.ok && pending === 0) view = data; // back to what the server has
  pollNow();
  emit();
  if (res.ok) return { ok: true, data: res.data };
  return {
    ok: false,
    state: res.state,
    error: res.httpStatus === 409 ? res.message || 'That row is already a task' : res.message || 'That did not save'
  };
}

// "Open in Outlook" on a row: the window sends only the row's id; the link is
// read from this module's own copy of the list and must be Outlook on the web
// (today-rules.outlookLinkFor). Null means nothing is opened.
function outlookLink(id) {
  return rules.outlookLinkFor(data, id);
}

function setWindowState({ open }) {
  const was = windowOpen;
  windowOpen = Boolean(open);
  if (!was && windowOpen && (status === 'ok' || status === 'idle')) pollNow();
  else if (was !== windowOpen) schedule();
}

// opts: { request, path, portalId, emit, openToday }
function init(opts) {
  request = opts.request;
  if (opts.path === false || !request) {
    status = 'off';
    return;
  }
  if (typeof opts.path === 'string' && opts.path) path = opts.path;
  portalId = opts.portalId || null;
  if (typeof opts.emit === 'function') emit = opts.emit;
  if (typeof opts.openToday === 'function') openToday = opts.openToday;
  schedule(CATCH_UP_DELAY_MS);
  try {
    require('electron').powerMonitor.on('resume', () => {
      clearTimeout(resumeTimer);
      resumeTimer = setTimeout(pollNow, CATCH_UP_DELAY_MS);
    });
  } catch {
    // powerMonitor unavailable on some setups: the regular poll still covers it.
  }
}

function dispose() {
  clearTimeout(timer);
  clearTimeout(resumeTimer);
  timer = null;
  resumeTimer = null;
}

module.exports = { init, dispose, snapshot, act, pollNow, setWindowState, outlookLink };
