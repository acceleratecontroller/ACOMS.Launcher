'use strict';

// ---------------------------------------------------------------------------
// Start-up check — DEVELOPERS ONLY
// ---------------------------------------------------------------------------
// Opens every kind of window the Launcher has (picker, chat, tasks, calendar,
// a pop-up card, the picture viewer, the call device check), takes a
// screenshot of each, collects every console warning and error from every
// window and from the main process, writes a JSON report and quits. Used to
// prove an Electron upgrade broke nothing visible. main.js only loads it when
// the Launcher runs from source and ACOMS_LAUNCHER_STARTUP_CHECK names a
// folder for the results (scripts/startup-check.js sets it up).

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run({ showPicker, openChat, openTasks, openCalendar, openImageViewer, popup, calls }) {
  if (app.isPackaged) return;
  const dir = process.env.ACOMS_LAUNCHER_STARTUP_CHECK;
  fs.mkdirSync(dir, { recursive: true });
  const report = { electron: process.versions.electron, chrome: process.versions.chrome, windows: [], console: [], main: [], errors: [] };

  process.on('warning', (w) => report.main.push(`${w.name}: ${w.message}`));
  const watch = (contents, label) => {
    contents.on('console-message', (event) => {
      // Electron 35+: one event object, level is a word.
      const level = event && typeof event.level === 'string' ? event.level : 'info';
      if (level === 'warning' || level === 'error') {
        report.console.push(`${label} [${level}] ${event.message} (${event.sourceId || ''}:${event.lineNumber || ''})`);
      }
    });
    contents.on('render-process-gone', (_e, details) => report.errors.push(`${label} renderer gone: ${details.reason}`));
    contents.on('preload-error', (_e, preloadPath, error) => report.errors.push(`${label} preload error ${preloadPath}: ${error.message}`));
  };
  app.on('web-contents-created', (_e, contents) => watch(contents, `wc${contents.id}`));

  async function shot(name, find) {
    let win = null;
    for (let i = 0; i < 50 && !win; i += 1) {
      win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && find(w));
      if (!win) await sleep(200);
    }
    if (!win) {
      report.errors.push(`${name}: no window`);
      return;
    }
    for (let i = 0; i < 50 && win.webContents.isLoading(); i += 1) await sleep(200);
    // In front, so it is drawn (a covered window may not be).
    if (name !== 'popup') {
      win.show();
      win.moveTop();
      win.focus();
    }
    await sleep(1500); // let it draw and its first data arrive
    let img = null;
    for (let i = 0; i < 5 && !img; i += 1) {
      try {
        img = await win.webContents.capturePage();
      } catch (err) {
        if (i === 4) throw new Error(`${name}: ${err.message}`);
        await sleep(800);
      }
    }
    const file = path.join(dir, `${name}.png`);
    fs.writeFileSync(file, img.toPNG());
    report.windows.push({ name, url: win.webContents.getURL(), title: win.getTitle(), size: win.getSize(), file });
  }
  const byPage = (page) => (w) => w.webContents.getURL().split(/[?#]/)[0].endsWith(`/${page}`);

  (async () => {
    try {
      showPicker();
      await shot('picker', byPage('picker.html'));
      openChat();
      await sleep(6000); // the first chat sync comes 5 s after start
      await shot('chat', byPage('chat.html'));
      openTasks();
      await shot('tasks', byPage('tasks.html'));
      openCalendar();
      await shot('calendar', byPage('calendar.html'));
      popup.show({ kind: 'chat', label: 'ACOMS Chat', title: 'Start-up check', body: 'A pop-up card, drawn by the Launcher.', key: 'startup-check', sticky: true });
      await shot('popup', byPage('popup.html'));
      openImageViewer({ id: 'startup-check', name: 'picture.png' });
      await shot('image-viewer', byPage('image-viewer.html'));
      calls.openDeviceTest();
      await shot('device-check', byPage('call.html'));
    } catch (err) {
      report.errors.push(String((err && err.stack) || err));
    }
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
    app.quit();
  })();
}

module.exports = { run };
