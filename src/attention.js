'use strict';

// ---------------------------------------------------------------------------
// The attention alert
// ---------------------------------------------------------------------------
// Someone pressed the ! in chat (attention-rules.js has the story). This draws
// the big alert: a transparent window of its own in the middle of the screen
// the mouse is on, above everything. No card: just the mark in its glow with
// their name beside it. Clicking the mark or the name opens the chat; the
// round x dismisses it. It stays until one of those is clicked.
//
// Built like the pop-up cards (popup.js) and for the same reasons: drawn by
// the launcher so no OS setting can hide it; never takes the keyboard; a
// window is never hidden and re-shown, and one that has been up a while is
// swapped for a fresh one, because a long-lived pop-up window on Windows can
// stop taking clicks.

const { BrowserWindow, ipcMain, screen, shell } = require('electron');
const path = require('path');
const { alertBounds, bigName, nameSize, riseBounds, RISE_MS, MAX_ALERTS } = require('./attention-rules');

const REFRESH_MS = 5 * 60 * 1000;

// key -> { key, name, time, slot, win, bornAt, onOpen }
const alerts = new Map();
let refreshTimer = null;

function buildWindow() {
  const win = new BrowserWindow({
    width: 10,
    height: 10,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // Never take the keyboard from whatever the person is typing into. A
    // non-focusable window still receives clicks.
    focusable: false,
    title: 'ACOMS Launcher attention',
    webPreferences: {
      preload: path.join(__dirname, 'attention-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, 'attention.html'));
  return win;
}

function freeSlot() {
  const used = new Set([...alerts.values()].map((a) => a.slot));
  for (let i = 0; i < MAX_ALERTS; i += 1) if (!used.has(i)) return i;
  return MAX_ALERTS - 1;
}

// Give an alert its window. `animate` false is a fresh window taking over
// from an old one: it must not drop in and shake again.
function open(alert, { animate }) {
  const old = alert.win;
  const win = buildWindow();
  alert.win = win;
  alert.bornAt = Date.now();
  win.webContents.once('did-finish-load', () => {
    if (alerts.get(alert.key) !== alert || alert.win !== win) {
      if (!win.isDestroyed()) win.destroy();
      return;
    }
    // A new alert starts below the bottom of the screen and rises to its place.
    win.setBounds(animate ? riseBounds(alert.workArea, alert.bounds, 0) : alert.bounds);
    const big = bigName(alert.name);
    win.webContents.send('attention:show', {
      key: alert.key,
      name: big,
      size: nameSize(big),
      // The small line: when it was sent, and the full name if the big one is
      // only the first name.
      time: [alert.time, big !== alert.name ? alert.name : ''].filter(Boolean).join(' · '),
      animate
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.showInactive();
    win.moveTop();
    if (animate) rise(alert, win);
    if (old && !old.isDestroyed()) old.destroy();
  });
  win.on('closed', () => {
    // Closed by something other than us: the alert has not been dealt with.
    if (alerts.get(alert.key) === alert && alert.win === win) setTimeout(() => refresh(alert), 0);
  });
}

function rise(alert, win) {
  const started = Date.now();
  const timer = setInterval(() => {
    const t = (Date.now() - started) / RISE_MS;
    if (win.isDestroyed() || alert.win !== win) {
      clearInterval(timer);
      return;
    }
    win.setBounds(riseBounds(alert.workArea, alert.bounds, t));
    if (t >= 1) clearInterval(timer);
  }, 12);
}

function refresh(alert) {
  if (alerts.get(alert.key) !== alert) return;
  open(alert, { animate: false });
}

function sweep() {
  const now = Date.now();
  for (const alert of alerts.values()) {
    if (now - alert.bornAt > REFRESH_MS) refresh(alert);
  }
}

// Show the alert.
//   key    — who it is from (one alert per person: a second press replaces it)
//   name   — their name, the biggest thing on it
//   time   — when it was sent, as words ("3:02 pm")
//   onOpen — what Open chat does
function show({ key, name, time = '', onOpen } = {}) {
  if (!key || !name) return;
  const before = alerts.get(key);
  const slot = before ? before.slot : freeSlot();
  const at = screen.getCursorScreenPoint();
  const workArea = screen.getDisplayNearestPoint(at).workArea;
  const alert = {
    key,
    name: String(name),
    time: String(time || ''),
    slot,
    workArea,
    bounds: alertBounds(workArea, slot),
    win: before ? before.win : null,
    bornAt: Date.now(),
    onOpen: typeof onOpen === 'function' ? onOpen : null
  };
  alerts.set(key, alert);
  open(alert, { animate: true });
  // Two beeps: one is every other pop-up.
  shell.beep();
  setTimeout(() => shell.beep(), 350);
}

function dismiss(key) {
  const alert = alerts.get(key);
  if (!alert) return null;
  alerts.delete(key);
  if (alert.win && !alert.win.isDestroyed()) alert.win.destroy();
  return alert;
}

function init() {
  ipcMain.on('attention:open', (_event, key) => {
    const alert = dismiss(key);
    if (alert && alert.onOpen) {
      try {
        alert.onOpen();
      } catch (err) {
        console.error('attention open handler failed:', err.message);
      }
    }
  });
  ipcMain.on('attention:dismiss', (_event, key) => dismiss(key));
  refreshTimer = setInterval(sweep, 30 * 1000);
}

function dispose() {
  clearInterval(refreshTimer);
  refreshTimer = null;
  for (const key of [...alerts.keys()]) dismiss(key);
}

// For the tests and the smoke run: who has an alert up.
function showing() {
  return [...alerts.values()].map((a) => ({ key: a.key, name: a.name }));
}

module.exports = { init, dispose, show, dismiss, showing };
