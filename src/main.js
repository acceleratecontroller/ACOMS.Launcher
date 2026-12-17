'use strict';

const { app, BrowserWindow, ipcMain, nativeImage, shell, screen, Tray, Menu, net, clipboard } = require('electron');
const path = require('path');

// ---------------------------------------------------------------------------
// Developer overrides — ONLY when running from source (never in an installed
// build), so two Launchers can run side by side on one PC against a fake
// Controller (test/fake-controller.js, scripts/call-smoke.js):
//   ACOMS_LAUNCHER_USERDATA  a separate settings folder (and no single-instance lock)
//   ACOMS_LAUNCHER_PORTALS   a different portals.json
//   ACOMS_CALL_FAKE_MEDIA=1  Chromium's fake camera and microphone
//   ACOMS_CALL_AUTOTEST      caller | callee: the call autopilot (call-autotest.js)
// The settings folder has to be set before anything reads it (store.js reads
// it when it is first required), so this runs before the other requires.
const DEV = !app.isPackaged;
const DEV_USERDATA = DEV && process.env.ACOMS_LAUNCHER_USERDATA ? path.resolve(process.env.ACOMS_LAUNCHER_USERDATA) : null;
if (DEV_USERDATA) app.setPath('userData', DEV_USERDATA);
if (DEV && process.env.ACOMS_CALL_FAKE_MEDIA === '1') {
  // Not use-fake-ui-for-media-stream: that also answers screen-share
  // requests itself, skipping the Launcher's own picker the test is proving.
  // Permission comes from calls.js's handler, as it does for real.
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  // Two Launchers on one PC: with the GPU in use, the second one's fake
  // camera delivered no frames at all once this PC's screens had gone to
  // sleep (2026-12-04; reproduced with two bare Electron windows, cured by
  // this). The smoke test only; an installed Launcher never gets here.
  app.disableHardwareAcceleration();
}
const DEV_AUTOTEST = DEV && ['caller', 'callee'].includes(process.env.ACOMS_CALL_AUTOTEST) ? process.env.ACOMS_CALL_AUTOTEST : null;
const fs = require('fs');
const updater = require('./updater');
const notifications = require('./notifications');
const {
  windowKey,
  normaliseViews,
  viewUrl,
  decideNewWindow,
  findPortalForUrl: findPortalForUrlRule,
  sameUrl,
  viewerBounds
} = require('./window-rules');
const { normaliseLocal, visiblePortals, probeLocal } = require('./local-portals');
const chat = require('./chat');
const calls = require('./calls');
const tasks = require('./tasks');
const leave = require('./leave');
const chatFiles = require('./chat-files');
const chatCopy = require('./chat-copy');
const todayRules = require('./today-rules');
const popup = require('./popup');
const attention = require('./attention');
const autostart = require('./autostart');
const store = require('./store');
const contextMenu = require('./context-menu');
const jobFolder = require('./job-folder');
const { failureMessage } = require('./job-folder-rules');

// Thumbnails in chat load from acoms-file:// (chat-files.js); a scheme's
// privileges can only be granted before the app is ready.
chatFiles.registerScheme();

// Right-click menu (spelling suggestions, cut/copy/paste) for every window,
// hooked before any window exists so none is missed.
contextMenu.init();

// ---------------------------------------------------------------------------
// Portal config
// ---------------------------------------------------------------------------
// The portal list lives in portals.json at the project root so it can be
// edited without touching app logic. In a packaged build it is bundled
// alongside the app (see the "files" array in package.json).
const PORTALS_PATH =
  DEV && process.env.ACOMS_LAUNCHER_PORTALS
    ? path.resolve(process.env.ACOMS_LAUNCHER_PORTALS)
    : path.join(__dirname, '..', 'portals.json');

function loadConfig() {
  try {
    const raw = fs.readFileSync(PORTALS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.portals)) {
      throw new Error('portals.json must contain a "portals" array');
    }
    // Keep only the fields the UI needs, and ignore anything malformed.
    // `summary` (optional) is the path to that portal's launcher-summary
    // route; a portal without one is simply never polled.
    const list = parsed.portals
      .filter((p) => p && typeof p.id === 'string' && typeof p.url === 'string')
      .map((p) => ({
        ...p,
        summary: typeof p.summary === 'string' ? p.summary : null,
        // Optional named pages that get their own tile half and window
        // (WIP's Scheduler). See window-rules.js.
        views: normaliseViews(p.views)
      }))
      // `localOnly` portals run on this computer (the Brain Console); one pointing
      // anywhere else is dropped. See local-portals.js.
      .map(normaliseLocal)
      .filter(Boolean);
    // Optional Quick Note strip — two deep links into ACOMS.Controller: a
    // "new" action (compose a fresh note) and a "view" action (browse notes).
    // Older single-url configs still work as the "new" action.
    const qnRaw = parsed.quickNote;
    let qn = null;
    if (qnRaw && typeof qnRaw === 'object') {
      const newUrl =
        (qnRaw.new && typeof qnRaw.new.url === 'string' && qnRaw.new.url) ||
        (typeof qnRaw.url === 'string' && qnRaw.url) ||
        null;
      const viewUrl = qnRaw.view && typeof qnRaw.view.url === 'string' ? qnRaw.view.url : null;
      if (newUrl || viewUrl) {
        qn = {
          tagline: qnRaw.tagline || '',
          newUrl,
          newLabel: (qnRaw.new && qnRaw.new.label) || 'New Note',
          viewUrl,
          viewLabel: (qnRaw.view && qnRaw.view.label) || 'View Notes'
        };
      }
    }
    // Optional chat block: which portal hosts the chat routes. No block, no
    // chat — the picker simply doesn't offer it.
    const chatRaw = parsed.chat;
    const chatCfg =
      chatRaw && typeof chatRaw === 'object' && typeof chatRaw.portal === 'string'
        ? {
            portal: chatRaw.portal,
            sync: typeof chatRaw.sync === 'string' ? chatRaw.sync : undefined,
            // Where an A-number in a message links to (chat-links.js). v1.0.11
            // shipped without this line, so every A-number stayed plain text.
            jobs: chatRaw.jobs && typeof chatRaw.jobs === 'object' ? chatRaw.jobs : undefined
          }
        : null;
    // Optional tasks block: the local Tasks window (tasks.js). No block, no
    // Tasks window or tray icon.
    const tasksRaw = parsed.tasks;
    const tasksCfg =
      tasksRaw && typeof tasksRaw === 'object' && typeof tasksRaw.portal === 'string'
        ? {
            portal: tasksRaw.portal,
            sync: typeof tasksRaw.sync === 'string' ? tasksRaw.sync : undefined,
            jobs: tasksRaw.jobs && typeof tasksRaw.jobs === 'object' ? tasksRaw.jobs : undefined,
            email: typeof tasksRaw.email === 'string' ? tasksRaw.email : undefined,
            // The Today tab (today.js): on by default; a path overrides the
            // route, false switches it off.
            dayCheck:
              tasksRaw.dayCheck === false
                ? false
                : typeof tasksRaw.dayCheck === 'string' && tasksRaw.dayCheck.startsWith('/')
                  ? tasksRaw.dayCheck
                  : undefined
          }
        : null;
    // Optional leave block: the leave request cards (leave.js). No block, no cards.
    const leaveRaw = parsed.leave;
    const leaveCfg =
      leaveRaw &&
      typeof leaveRaw === 'object' &&
      typeof leaveRaw.portal === 'string' &&
      typeof leaveRaw.feed === 'string' &&
      typeof leaveRaw.act === 'string'
        ? {
            portal: leaveRaw.portal,
            feed: leaveRaw.feed,
            act: leaveRaw.act,
            page: typeof leaveRaw.page === 'string' ? leaveRaw.page : undefined,
            pagePortal: typeof leaveRaw.pagePortal === 'string' ? leaveRaw.pagePortal : undefined,
            ...(typeof leaveRaw.listPage === 'string' ? { listPage: leaveRaw.listPage } : {}),
            ...(typeof leaveRaw.calendar === 'string' ? { calendar: leaveRaw.calendar } : {})
          }
        : null;
    return { portals: list, quickNote: qn, chat: chatCfg, tasks: tasksCfg, leave: leaveCfg };
  } catch (err) {
    console.error('Failed to load portals.json:', err.message);
    return { portals: [], quickNote: null, chat: null, tasks: null, leave: null };
  }
}

// Every configured portal, and the ones shown: a localOnly portal is shown only while
// it answers on this computer (local-portals.js), re-checked whenever the picker opens.
let allPortals = [];
let portals = [];
let quickNote = null;
let chatConfig = null;
let tasksConfig = null;
let leaveConfig = null;

// ---------------------------------------------------------------------------
// Window bookkeeping
// ---------------------------------------------------------------------------
let pickerWindow = null;
let tray = null;
// Map of window KEY -> BrowserWindow[] for every open portal window. The key
// is the portal id, or `<portal id>#<view id>` for a view's window (see
// window-rules.js). A portal can have several windows since 2026-09-22; the
// array is kept most-recently-focused first, so "bring WIP to the front"
// means the WIP window you were last in.
const portalWindows = new Map();

function liveWindows(key) {
  const wins = (portalWindows.get(key) || []).filter((w) => !w.isDestroyed());
  if (wins.length) portalWindows.set(key, wins);
  else portalWindows.delete(key);
  return wins;
}

function allPortalWindows() {
  const out = [];
  for (const key of Array.from(portalWindows.keys())) {
    for (const win of liveWindows(key)) out.push({ key, win });
  }
  return out;
}

function rememberFocus(key, win) {
  const wins = liveWindows(key).filter((w) => w !== win);
  wins.unshift(win);
  portalWindows.set(key, wins);
}
// Dedicated Quick Note window (a single reusable scratchpad, separate from the
// portal windows above).
let quickNoteWindow = null;
// The chat window — one, reused.
let chatWindow = null;
// On the command line: open chat rather than the picker (chat's pinned button).
const OPEN_CHAT_ARG = '--open-chat';
// The Tasks window — one, reused — and its command-line switch.
let tasksWindow = null;
const OPEN_TASKS_ARG = '--open-tasks';
// Sentinel id included in the "open" list so the picker can show a dot on the
// Quick Note button while its window is open.
const QUICK_NOTE_ID = '__quicknote__';

// Keys with at least one live window (portal ids and view keys alike).
function openPortalIds() {
  const ids = Array.from(portalWindows.keys()).filter((key) => liveWindows(key).length > 0);
  if (quickNoteWindow && !quickNoteWindow.isDestroyed()) {
    ids.push(QUICK_NOTE_ID);
  }
  return ids;
}

// Tell the picker (if it's open) which portals currently have a window, so it
// can show the "open" indicator dots.
function notifyOpenStateChanged() {
  if (pickerWindow && !pickerWindow.isDestroyed()) {
    pickerWindow.webContents.send('portals:open-changed', openPortalIds());
  }
}

function findPortalForUrl(url) {
  return findPortalForUrlRule(url, portals);
}

// A page served over https from one of the configured portals — the only
// pages allowed to ask the Launcher for anything (portal-preload.js).
function isPortalPage(url) {
  return typeof url === 'string' && /^https:\/\//i.test(url) && Boolean(findPortalForUrl(url));
}

// What happens when page content asks for a new window (target="_blank" or
// window.open). Until 2026-09-22 a link to one of our portals was routed INTO
// that portal's one existing window, which is what made "Open job in WIP"
// from the scheduler replace the board. Now (window-rules.decideNewWindow):
// a page already showing in one of our windows is focused; any other page of
// ours opens a brand-new window; anything else goes to the default browser.
function handleNewWindow(url) {
  const open = allPortalWindows().map(({ key, win }) => ({ key, url: win.webContents.getURL() }));
  const decision = decideNewWindow(url, portals, open);
  if (decision.action === 'focus') {
    const target = liveWindows(decision.key).find((w) => sameUrl(w.webContents.getURL(), url));
    if (target) bringForward(target);
  } else if (decision.action === 'new') {
    openPortal(decision.portalId, decision.url, { newWindow: true });
  } else if (decision.action === 'external') {
    shell.openExternal(decision.url);
  }
  return { action: 'deny' };
}

function bringForward(win) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function attachLinkHandling(contents) {
  contents.setWindowOpenHandler(({ url }) => handleNewWindow(url));
}

// ---------------------------------------------------------------------------
// Picker window
// ---------------------------------------------------------------------------
const PICKER_WIDTH = 420;
// The height of the page itself (the title bar is extra): tall enough for the
// leave strip plus seven portals without a scrollbar. It only scrolls if you
// add more portals, or on a screen too short to fit it.
const PICKER_HEIGHT = 820;
// Room left below the picker for an auto-hidden macOS Dock to slide up over,
// so the picker sits above it rather than behind it.
const AUTO_HIDE_DOCK_CLEARANCE = 96;

// Decide where the picker pops up.
//   macOS  – just above the Dock, centred on the cursor (the Dock icon sits
//            under the cursor when 'activate' fires), so it appears above the
//            icon you clicked. Assumes the Dock is along the bottom.
//   Windows/Linux – bottom-right, just above the taskbar, near the system tray
//            icon it is summoned from.
function positionPicker(win) {
  const cursor = screen.getCursorScreenPoint();
  const { workArea, bounds } = screen.getDisplayNearestPoint(cursor);
  const [width, height] = win.getSize();
  const margin = 12;

  // When the Dock auto-hides, macOS reserves no screen space for it, so the
  // work area reaches the bottom edge and our window would sit under the Dock
  // when it slides up. Detect "no inset on any edge" and leave clearance.
  const bottomInset = bounds.y + bounds.height - (workArea.y + workArea.height);
  const sideInset = Math.max(
    workArea.x - bounds.x,
    bounds.x + bounds.width - (workArea.x + workArea.width)
  );
  const dockAutoHidden = process.platform === 'darwin' && bottomInset < 2 && sideInset < 2;
  const bottomGap = dockAutoHidden ? AUTO_HIDE_DOCK_CLEARANCE : margin;

  let x;
  if (process.platform === 'darwin') {
    x = Math.round(cursor.x - width / 2);
    x = Math.max(workArea.x + margin, Math.min(x, workArea.x + workArea.width - width - margin));
  } else {
    x = workArea.x + workArea.width - width - margin;
  }
  const y = workArea.y + workArea.height - height - bottomGap;

  win.setPosition(x, y);
}

function showPicker() {
  refreshLocalPortals().catch(() => {});
  // Fresh leave every time the picker is opened, not only on the minute.
  leave.poll().catch(() => {});
  if (pickerWindow && !pickerWindow.isDestroyed()) {
    positionPicker(pickerWindow);
    pickerWindow.show();
    pickerWindow.focus();
    return;
  }

  // Never taller than the screen it opens on.
  let pickerHeight = PICKER_HEIGHT;
  try {
    pickerHeight = Math.min(PICKER_HEIGHT, screen.getPrimaryDisplay().workArea.height - 80);
  } catch {
    // Keep the full height.
  }

  pickerWindow = new BrowserWindow({
    width: PICKER_WIDTH,
    height: pickerHeight,
    useContentSize: true,
    show: false,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    title: 'ACOMS Launcher',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  attachLinkHandling(pickerWindow.webContents);
  pickerWindow.loadFile(path.join(__dirname, 'picker.html'));

  pickerWindow.once('ready-to-show', () => {
    positionPicker(pickerWindow);
    pickerWindow.show();
    pickerWindow.focus();
  });

  pickerWindow.on('closed', () => {
    pickerWindow = null;
  });
}

// Tuck the picker away after a portal is launched, so it isn't always sitting
// on screen. The Dock icon (macOS) or tray icon (Windows) brings it back.
function hidePicker() {
  if (pickerWindow && !pickerWindow.isDestroyed() && pickerWindow.isVisible()) {
    pickerWindow.hide();
  }
}

// ---------------------------------------------------------------------------
// System tray (Windows / Linux)
// ---------------------------------------------------------------------------
// Windows has no Dock, and clicking a running app's taskbar button focuses an
// open portal window rather than re-summoning the picker. A tray icon next to
// the clock is the reliable "bring the picker back" affordance there. macOS
// keeps its Dock-based behaviour and gets no tray.
function createTray() {
  if (process.platform === 'darwin') return;

  try {
    const iconFile = process.platform === 'win32' ? 'tray.ico' : 'tray.png';
    tray = new Tray(path.join(__dirname, iconFile));
    refreshTrayTooltip();
    refreshTrayMenu();

    // Left-click (or double-click) the tray icon pops the picker straight up.
    tray.on('click', () => showPicker());
    tray.on('double-click', () => showPicker());
  } catch (err) {
    // A missing system tray shouldn't take the app down; the picker still
    // opens on launch and via the single-instance relaunch handler.
    console.error('Could not create tray icon:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Chat's own tray icon (Windows / Linux)
// ---------------------------------------------------------------------------
// A second icon beside the Launcher's, always there while the Launcher runs:
// one click opens chat (Dion, 2026-10-09: "its own ... icon ... so its just
// always there easy to click and open"). A red dot on it means unread
// messages; the count is in the tooltip, as with the Launcher's icon.
let chatTray = null;
let chatTrayUnread = null; // which icon is showing, so it is only swapped on change

function chatTrayIcon(unread) {
  const name = unread ? 'chat-tray-unread' : 'chat-tray';
  return path.join(__dirname, `${name}.${process.platform === 'win32' ? 'ico' : 'png'}`);
}

function createChatTray() {
  if (process.platform === 'darwin' || !chatConfig) return;
  try {
    chatTray = new Tray(chatTrayIcon(false));
    chatTrayUnread = false;
    chatTray.on('click', () => openChat());
    chatTray.on('double-click', () => openChat());
    refreshChatTray();
  } catch (err) {
    // Chat is still in the Launcher's tray menu and the picker.
    console.error('Could not create chat tray icon:', err.message);
  }
}

function refreshChatTray() {
  if (!chatTray || chatTray.isDestroyed()) return;
  const unread = chat.unreadTotal();
  if ((unread > 0) !== chatTrayUnread) {
    chatTrayUnread = unread > 0;
    chatTray.setImage(chatTrayIcon(chatTrayUnread));
  }
  chatTray.setToolTip(
    unread > 0 ? `ACOMS Chat — ${unread} unread ${unread === 1 ? 'message' : 'messages'}` : 'ACOMS Chat'
  );
  chatTray.setContextMenu(
    Menu.buildFromTemplate([
      { label: unread > 0 ? `Open chat — ${unread} unread` : 'Open chat', click: () => openChat() },
      { label: 'Open ACOMS Launcher', click: () => showPicker() }
    ])
  );
}

// ---------------------------------------------------------------------------
// The Tasks tray icon (Windows / Linux)
// ---------------------------------------------------------------------------
// Like chat's: its own icon beside the Launcher's, one click opens the Tasks
// window (Dion, 2026-10-19: "gets its own icon like the chat app does" — tray
// only, no taskbar button). A red dot means tasks of yours are overdue; the
// count is in the tooltip. Admins only for now, so it is made the first time
// sync says the person is an ADMIN and never shown to anyone else.
let tasksTray = null;
let tasksTrayDue = null; // which icon is showing, so it is only swapped on change

function tasksTrayIcon(due) {
  const name = due ? 'tasks-tray-due' : 'tasks-tray';
  return path.join(__dirname, `${name}.${process.platform === 'win32' ? 'ico' : 'png'}`);
}

// All the picker gets: whether to offer the button, and a number.
function tasksBadge() {
  return { enabled: Boolean(tasksConfig) && tasks.isAdmin(), overdue: tasks.overdueCount() };
}

function tasksMenuLabel() {
  const n = tasks.overdueCount();
  return n > 0 ? `Tasks — ${n} overdue` : 'Tasks';
}

function refreshTasksTray() {
  if (process.platform === 'darwin' || !tasksConfig) return;
  if (!tasks.isAdmin()) {
    if (tasksTray && !tasksTray.isDestroyed()) tasksTray.destroy();
    tasksTray = null;
    return;
  }
  if (!tasksTray || tasksTray.isDestroyed()) {
    try {
      tasksTray = new Tray(tasksTrayIcon(false));
      tasksTrayDue = false;
      tasksTray.on('click', () => openTasks());
      tasksTray.on('double-click', () => openTasks());
    } catch (err) {
      // Tasks is still in the Launcher's tray menu.
      console.error('Could not create tasks tray icon:', err.message);
      tasksTray = null;
      return;
    }
  }
  const overdue = tasks.overdueCount();
  if ((overdue > 0) !== tasksTrayDue) {
    tasksTrayDue = overdue > 0;
    tasksTray.setImage(tasksTrayIcon(tasksTrayDue));
  }
  tasksTray.setToolTip(overdue > 0 ? `ACOMS Tasks — ${overdue} overdue` : 'ACOMS Tasks');
  tasksTray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open tasks', click: () => openTasks() },
      { label: 'New task…', click: () => openTasks('new-task') },
      { label: 'New quick note…', click: () => openTasks('new-note') },
      { type: 'separator' },
      { label: 'Open ACOMS Launcher', click: () => showPicker() }
    ])
  );
}

// Windows has no badge on a tray icon, so the count lives in the tooltip —
// the thing you get by hovering the icon you were already reaching for.
function refreshTrayTooltip() {
  if (!tray || tray.isDestroyed()) return;
  const badge = notifications.totalBadge();
  const unread = chat.unreadTotal();
  const parts = [];
  if (badge > 0) parts.push(`${badge} waiting on you`);
  if (unread > 0) parts.push(`${unread} unread ${unread === 1 ? 'message' : 'messages'}`);
  tray.setToolTip(
    parts.length > 0 ? `ACOMS Launcher — ${parts.join(', ')}` : `ACOMS Launcher ${app.getVersion()}`
  );
}

// The tray menu carries the update and notification state, so it has to be
// rebuilt whenever either moves — Electron menus are immutable once set.
function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;

  const u = updater.snapshot();
  const badge = notifications.totalBadge();
  const items = [
    { label: 'Open ACOMS Launcher', click: () => showPicker() },
    { type: 'separator' },
    {
      label: badge > 0 ? `${badge} waiting on you` : 'Nothing waiting on you',
      enabled: false
    },
    { label: 'Check portals now', click: () => notifications.pollAll() },
    ...(chatConfig
      ? [
          {
            label: chat.unreadTotal() > 0 ? `Chat — ${chat.unreadTotal()} unread` : 'Chat',
            click: () => openChat()
          }
        ]
      : []),
    ...(tasks.isAdmin() ? [{ label: tasksMenuLabel(), click: () => openTasks() }] : []),
    { type: 'separator' },
    { label: `Version ${u.version}`, enabled: false }
  ];

  if (u.status === 'ready') {
    items.push({
      label: `Restart to update to ${u.newVersion || 'the new version'}`,
      click: () => updater.quitAndInstall()
    });
  } else if (u.status === 'manual') {
    // Unsigned macOS build — we can spot the update but not apply it.
    items.push({
      label: `Download ${u.newVersion ? `version ${u.newVersion}` : 'the update'}…`,
      click: () => shell.openExternal(updater.RELEASES_PAGE)
    });
  } else if (u.status === 'downloading') {
    items.push({ label: u.message, enabled: false });
  } else {
    items.push({ label: 'Check for updates…', click: () => updater.check({ manual: true }) });
  }

  if (autostart.supported()) {
    items.push(
      { type: 'separator' },
      {
        label: process.platform === 'darwin' ? 'Start at login' : 'Start with Windows',
        type: 'checkbox',
        checked: autostart.isOn(),
        click: (item) => {
          autostart.set(item.checked);
          refreshTrayMenu();
        }
      }
    );
  }

  items.push({ type: 'separator' }, { label: 'Quit', click: () => app.quit() });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

// ---------------------------------------------------------------------------
// Portal windows
// ---------------------------------------------------------------------------
// Open (or focus) a portal window.
//   - From the picker: openPortal(id) with no targetUrl — focus the window
//     you were last in, untouched (never reload), matching the picker's
//     contract. With opts.newWindow (the tile's "+" or Shift-click) a second
//     window opens beside it.
//   - opts.view: one of the portal's named views (WIP's Scheduler) — its own
//     window, keyed apart from the portal's ordinary windows.
//   - Every portal window opens maximised.
//   - From a cross-app link / notification: openPortal(id, targetUrl) —
//     focus the window AND navigate it to the linked page. handleNewWindow
//     passes newWindow instead, so a link never hijacks a window.
function openPortal(id, targetUrl, opts = {}) {
  const portal = portals.find((p) => p.id === id);
  if (!portal) {
    console.error('Unknown portal id:', id);
    return;
  }
  const view = opts.view ? (portal.views || []).find((v) => v.id === opts.view) : null;
  if (opts.view && !view) {
    console.error('Unknown view', opts.view, 'for portal', id);
    return;
  }
  const key = windowKey(id, view ? view.id : null);

  const existing = liveWindows(key)[0];
  if (existing && !opts.newWindow) {
    // Only navigate when a specific deep link was requested and it differs
    // from what's already showing; a plain picker click never reloads.
    if (targetUrl && !sameUrl(targetUrl, existing.webContents.getURL())) {
      existing.loadURL(targetUrl);
    }
    bringForward(existing);
    hidePicker();
    return;
  }

  // Every portal opens maximised, as the Scheduler always has (Dion,
  // 2026-09-25: "when you open any of the apps they open full screen").
  // Maximised, not true full-screen: the title bar and taskbar stay, and
  // restoring the window gives back a normal 1280x860 one. Created hidden and
  // shown after maximising, so it doesn't flash small first.
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: false,
    title: view ? `${portal.name} — ${view.label}` : portal.name,
    webPreferences: {
      // window.acomsLauncher: the 📁 job-folder buttons in WIP.
      preload: path.join(__dirname, 'portal-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  attachLinkHandling(win.webContents);
  win.loadURL(targetUrl || (view ? viewUrl(portal, view) : portal.url));
  win.maximize();
  win.show();

  rememberFocus(key, win);
  notifyOpenStateChanged();
  hidePicker();

  win.on('focus', () => rememberFocus(key, win));
  win.on('closed', () => {
    liveWindows(key);
    notifyOpenStateChanged();
  });
}

// ---------------------------------------------------------------------------
// Quick Note window
// ---------------------------------------------------------------------------
// A separate, smaller window that jumps straight to a fresh Quick Note in
// ACOMS.Controller (via the deep link in portals.json). Reused (focused) if
// already open rather than spawning duplicates, and shares the app session so
// it stays logged in like any portal.
function openQuickNote(action) {
  if (!quickNote) return;
  const url = action === 'view' ? quickNote.viewUrl : quickNote.newUrl;
  if (!url) return;

  if (quickNoteWindow && !quickNoteWindow.isDestroyed()) {
    // Navigate the existing window to the requested action (a fresh note for
    // "new", the list for "view") and bring it forward.
    quickNoteWindow.loadURL(url);
    if (quickNoteWindow.isMinimized()) quickNoteWindow.restore();
    quickNoteWindow.show();
    quickNoteWindow.focus();
    hidePicker();
    return;
  }

  quickNoteWindow = new BrowserWindow({
    width: 900,
    height: 720,
    title: 'Quick Notes',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  attachLinkHandling(quickNoteWindow.webContents);
  quickNoteWindow.loadURL(url);

  notifyOpenStateChanged();
  hidePicker();

  quickNoteWindow.on('closed', () => {
    quickNoteWindow = null;
    notifyOpenStateChanged();
  });
}

// ---------------------------------------------------------------------------
// Chat window
// ---------------------------------------------------------------------------
// A local page (chat.html), not a portal: it gets its own preload and talks
// only to chat.js over IPC. Opened from the picker, the tray, or by clicking a
// message notification — which passes the conversation to land on.
function reportChatWindow() {
  const open = Boolean(chatWindow && !chatWindow.isDestroyed() && chatWindow.isVisible());
  chat.setWindowState({
    open: open && !chatWindow.isMinimized(),
    focused: open && chatWindow.isFocused()
  });
}

// All the picker gets: enough for a button and a number, no message text.
function chatBadge() {
  const { status, unreadTotal } = chat.snapshot();
  return { enabled: Boolean(chatConfig), status, unreadTotal };
}

// Chat gets a taskbar button of its own on Windows, with its own icon (Dion,
// 2026-10-09). Before, it sat under the one Launcher button beside Controller
// and every other portal, looking identical in the taskbar and Alt-Tab, so it
// was easy to land in one when you meant the other ("it gets mixed up ... and
// switches to the chat app and vice versa" — not just him).
const CHAT_APP_ID = 'com.acceleratecontroller.acoms.launcher.chat';

// The taskbar reads the icon from disk, and it can't see inside app.asar, so
// the .ico ships unpacked beside it (build.asarUnpack in package.json).
function outsideAsar(file) {
  return file.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

function giveChatItsOwnTaskbarButton(win) {
  if (process.platform !== 'win32') return;
  const details = {
    appId: CHAT_APP_ID,
    appIconPath: outsideAsar(path.join(__dirname, 'chat.ico')),
    appIconIndex: 0,
    relaunchDisplayName: 'ACOMS Chat'
  };
  // Pinned, the button starts the Launcher straight into chat. Running from
  // source there is no installed program to point it at.
  if (app.isPackaged) details.relaunchCommand = `"${process.execPath}" ${OPEN_CHAT_ARG}`;
  try {
    win.setAppDetails(details);
  } catch (err) {
    console.error('Could not give chat its own taskbar button:', err.message);
  }
}

function openChat(conversationId) {
  if (!chatConfig) return;
  if (conversationId) chat.selectConversation(conversationId);

  if (chatWindow && !chatWindow.isDestroyed()) {
    if (chatWindow.isMinimized()) chatWindow.restore();
    chatWindow.show();
    chatWindow.focus();
    hidePicker();
    return;
  }

  // With chat's own tray icon there, that icon IS the way back to chat, so the
  // window stays off the taskbar (Dion, 2026-10-09: the taskbar button "just
  // takes up space and isn't needed"). No tray icon (macOS, or the tray
  // failed) and the window keeps its taskbar button, or it could be lost.
  const fromTray = Boolean(chatTray && !chatTray.isDestroyed());

  chatWindow = new BrowserWindow({
    skipTaskbar: fromTray,
    width: 820,
    height: 640,
    minWidth: 560,
    minHeight: 400,
    title: 'ACOMS Chat',
    // On Windows the title bar shows no icon at all (Dion, 2026-10-09: the
    // little bubble up there "looks terrible ... would be better if it wasn't
    // there at all"): a fully transparent one draws nothing. The tray icon is
    // chat's real icon.
    icon:
      process.platform === 'win32'
        ? nativeImage.createFromBitmap(Buffer.alloc(32 * 32 * 4), { width: 32, height: 32 })
        : path.join(__dirname, 'chat.png'),
    webPreferences: {
      preload: path.join(__dirname, 'chat-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  // Links in messages open like any other link: a portal's in its window,
  // anything else in the browser. The chat page itself never navigates away.
  // No "File Edit View Window Help" strip: none of it is for chat (Dion,
  // 2026-10-09). Copy, paste and the page's own Ctrl+F still work without it.
  if (process.platform !== 'darwin') chatWindow.removeMenu();
  giveChatItsOwnTaskbarButton(chatWindow);
  attachLinkHandling(chatWindow.webContents);
  chatWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  chatWindow.loadFile(path.join(__dirname, 'chat.html'));

  // Off the taskbar, a minimised window would shrink to a stray title bar in
  // the corner of the screen; put it away instead. The tray icon brings it
  // back (openChat restores and shows it).
  if (fromTray) chatWindow.on('minimize', () => chatWindow.hide());

  for (const evt of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore']) {
    chatWindow.on(evt, reportChatWindow);
  }
  chatWindow.on('closed', () => {
    chatWindow = null;
    reportChatWindow();
  });

  hidePicker();
}

// ---------------------------------------------------------------------------
// Tasks window
// ---------------------------------------------------------------------------
// A local page (tasks.html), like chat: it opens instantly because nothing is
// fetched to draw it, and it talks only to tasks.js over IPC. `command` (from
// the tray menu) asks it to start a new task or note once it's up.
const TASKS_APP_ID = 'com.acceleratecontroller.acoms.launcher.tasks';
let tasksWindowReady = false;
let tasksPendingCommand = null;

function reportTasksWindow() {
  const open = Boolean(tasksWindow && !tasksWindow.isDestroyed() && tasksWindow.isVisible());
  tasks.setWindowState({
    open: open && !tasksWindow.isMinimized(),
    focused: open && tasksWindow.isFocused()
  });
}

function sendTasksCommand(command) {
  if (!command) return;
  if (tasksWindowReady && tasksWindow && !tasksWindow.isDestroyed()) {
    tasksWindow.webContents.send('tasks:command', command);
  } else {
    tasksPendingCommand = command;
  }
}

// ---------------------------------------------------------------------------
// Calendar window
// ---------------------------------------------------------------------------
// A local page, as chat and tasks are, so it opens at once: a month of public
// holidays, RDOs, company events and who is on leave. Read-only.
let calendarWindow = null;

function openCalendar() {
  if (!leave.hasCalendar()) return;
  if (calendarWindow && !calendarWindow.isDestroyed()) {
    bringForward(calendarWindow);
    hidePicker();
    return;
  }
  calendarWindow = new BrowserWindow({
    width: 1040,
    height: 720,
    minWidth: 560,
    minHeight: 460,
    title: 'ACOMS Calendar',
    backgroundColor: '#0f1419',
    webPreferences: {
      preload: path.join(__dirname, 'calendar-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  if (process.platform !== 'darwin') calendarWindow.removeMenu();
  attachLinkHandling(calendarWindow.webContents);
  calendarWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  calendarWindow.loadFile(path.join(__dirname, 'calendar.html'));
  calendarWindow.on('closed', () => {
    calendarWindow = null;
  });
  hidePicker();
}

function openTasks(command) {
  if (!tasksConfig) return;

  if (tasksWindow && !tasksWindow.isDestroyed()) {
    bringForward(tasksWindow);
    sendTasksCommand(command);
    hidePicker();
    return;
  }

  // Its tray icon is the way back, so no taskbar button (Dion's pick, as chat).
  const fromTray = Boolean(tasksTray && !tasksTray.isDestroyed());
  tasksWindowReady = false;
  tasksPendingCommand = command || null;

  tasksWindow = new BrowserWindow({
    skipTaskbar: fromTray,
    width: 980,
    height: 720,
    minWidth: 620,
    minHeight: 420,
    title: 'ACOMS Tasks',
    backgroundColor: '#0f1419',
    // No title-bar icon on Windows, as chat (a transparent one draws nothing).
    icon:
      process.platform === 'win32'
        ? nativeImage.createFromBitmap(Buffer.alloc(32 * 32 * 4), { width: 32, height: 32 })
        : path.join(__dirname, 'tasks-tray.png'),
    webPreferences: {
      preload: path.join(__dirname, 'tasks-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  if (process.platform !== 'darwin') tasksWindow.removeMenu();
  if (process.platform === 'win32') {
    // Its own group in Alt-Tab, apart from the portals (chat's reason).
    const details = {
      appId: TASKS_APP_ID,
      appIconPath: outsideAsar(path.join(__dirname, 'tasks.ico')),
      appIconIndex: 0,
      relaunchDisplayName: 'ACOMS Tasks'
    };
    if (app.isPackaged) details.relaunchCommand = `"${process.execPath}" ${OPEN_TASKS_ARG}`;
    try {
      tasksWindow.setAppDetails(details);
    } catch (err) {
      console.error('Could not set the tasks window details:', err.message);
    }
  }
  // A job opens in WIP's window, a source email in ACOMS.Email's, anything
  // else in the browser — the Launcher's usual link handling.
  attachLinkHandling(tasksWindow.webContents);
  tasksWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  tasksWindow.webContents.on('did-finish-load', () => {
    tasksWindowReady = true;
    const pendingCommand = tasksPendingCommand;
    tasksPendingCommand = null;
    sendTasksCommand(pendingCommand);
  });
  tasksWindow.loadFile(path.join(__dirname, 'tasks.html'));

  if (fromTray) tasksWindow.on('minimize', () => tasksWindow.hide());
  for (const evt of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore']) {
    tasksWindow.on(evt, reportTasksWindow);
  }
  tasksWindow.on('closed', () => {
    tasksWindow = null;
    tasksWindowReady = false;
    reportTasksWindow();
  });

  hidePicker();
}

// A file the chat window wants sent: a name, a type and the bytes, nothing
// else carried through.
function cleanOutgoingFiles(files) {
  if (!Array.isArray(files)) return [];
  return files
    .filter((f) => f && typeof f.name === 'string' && f.data instanceof ArrayBuffer)
    .slice(0, 10)
    .map((f) => ({ name: f.name, type: typeof f.type === 'string' ? f.type : '', data: f.data }));
}

function attachmentArg(file) {
  if (!file || typeof file.id !== 'string' || !file.id) throw new Error('No such file');
  return { id: file.id, name: typeof file.name === 'string' ? file.name : 'file' };
}

// { ok: true } or { ok: false, error } — a failed open is shown in the window,
// not thrown across IPC.
async function runFileAction(fn) {
  try {
    return { ok: true, ...((await fn()) || {}) };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'That did not work' };
  }
}

// The picture viewer — one window, reused. Opened by clicking a picture in
// chat; nearly full screen on the monitor the chat window is on, so a small
// chat window no longer means a small picture.
let viewerWindow = null;
let viewerReady = false;
let viewerFile = null;

function openImageViewer(file) {
  viewerFile = file;

  if (viewerWindow && !viewerWindow.isDestroyed()) {
    if (viewerReady) viewerWindow.webContents.send('viewer:show', file);
    if (viewerWindow.isMinimized()) viewerWindow.restore();
    viewerWindow.show();
    viewerWindow.focus();
    return;
  }

  const near =
    chatWindow && !chatWindow.isDestroyed()
      ? screen.getDisplayMatching(chatWindow.getBounds())
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());

  viewerReady = false;
  viewerWindow = new BrowserWindow({
    ...viewerBounds(near.workArea),
    minWidth: 400,
    minHeight: 300,
    title: file.name,
    backgroundColor: '#05080b',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'image-viewer-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  viewerWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  viewerWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  viewerWindow.loadFile(path.join(__dirname, 'image-viewer.html'));
  viewerWindow.on('closed', () => {
    viewerWindow = null;
    viewerReady = false;
  });
}

// ---------------------------------------------------------------------------
// IPC (renderer <-> main)
// ---------------------------------------------------------------------------
async function refreshLocalPortals() {
  const up = await probeLocal(allPortals, net.fetch);
  const next = visiblePortals(allPortals, up);
  const changed = next.map((p) => p.id).join() !== portals.map((p) => p.id).join();
  portals = next;
  if (changed) {
    refreshTrayMenu();
    if (pickerWindow && !pickerWindow.isDestroyed()) pickerWindow.webContents.send('portals:list-changed', portals);
  }
}

ipcMain.handle('portals:get', () => ({
  portals,
  openIds: openPortalIds(),
  quickNote: quickNote
    ? {
        tagline: quickNote.tagline,
        newLabel: quickNote.newLabel,
        viewLabel: quickNote.viewLabel,
        hasNew: !!quickNote.newUrl,
        hasView: !!quickNote.viewUrl
      }
    : null,
  quickNoteId: QUICK_NOTE_ID
}));

// opts: { view?: string, newWindow?: boolean } — see openPortal.
ipcMain.handle('portal:open', (_event, id, opts) => {
  openPortal(id, undefined, opts && typeof opts === 'object' ? opts : {});
});

ipcMain.handle('quicknote:open', (_event, action) => {
  openQuickNote(action);
});

// Per-portal notification state for the picker's badges.
ipcMain.handle('notifications:get', () => notifications.snapshot());

ipcMain.handle('notifications:refresh', () => notifications.pollAll());

// Open a portal window directly at one of its notification items.
ipcMain.handle('notifications:open', (_event, portalId, itemPath) => {
  const portal = portals.find((p) => p.id === portalId);
  if (!portal) return;
  openPortal(portalId, notifications.resolveItemUrl(portal, { path: itemPath }));
});

// Chat. The picker only needs to know whether to offer it and how many are
// unread; everything else is the chat window's.
ipcMain.handle('chat:open', () => openChat());
ipcMain.handle('chat:badge', () => chatBadge());
ipcMain.handle('chat:get', () => chat.snapshot());
ipcMain.handle('chat:select-conversation', (_event, id) => chat.selectConversation(id));
// A search result: open its conversation AT that message.
ipcMain.handle('chat:open-at', (_event, conversationId, at) =>
  chat.selectConversation(conversationId, {
    at: at && typeof at === 'object' ? { id: String(at.id || ''), createdAt: String(at.createdAt || '') } : null
  })
);
ipcMain.handle('chat:edit', (_event, id, text) => chat.editMessage(id, text));
ipcMain.handle('chat:delete', (_event, id) => chat.deleteMessage(id));
ipcMain.on('chat:typing', () => chat.typing());
ipcMain.handle('chat:search', (_event, q) => chat.search(typeof q === 'string' ? q : ''));
ipcMain.handle('chat:job-cards', (_event, numbers) => chat.jobCards(numbers));
// A job's SharePoint folder on this computer (job-folder.js). Only the number
// comes from the window; the path is the card Controller sent.
ipcMain.handle('chat:open-job-folder', (_event, number) => {
  const n = typeof number === 'string' ? number.toUpperCase() : '';
  return jobFolder.open(n, chat.jobCardFor(n));
});
ipcMain.handle('chat:choose-jobs-root', () => jobFolder.chooseRoot(chatWindow));
// The same, from a portal page (WIP's 📁 buttons, portal-preload.js). Only a
// configured portal may ask. The folder comes from Controller's job card, as
// in chat; with no ACOMS folder chosen yet, the picker opens right here and
// the job is tried again, since the page has no settings of its own to offer.
ipcMain.handle('portal:open-job-folder', async (event, number) => {
  if (!isPortalPage(event.senderFrame && event.senderFrame.url)) {
    return { ok: false, reason: 'error', message: 'Not allowed from this page.' };
  }
  const n = typeof number === 'string' ? number.trim().toUpperCase() : '';
  const cards = await chat.jobCards([n]).catch(() => []);
  const card = (cards || []).find((c) => c.number === n) || null;
  let res = await jobFolder.open(n, card);
  if (!res.ok && ['no-root', 'root-missing', 'no-libraries'].includes(res.reason)) {
    const settings = await jobFolder.chooseRoot(BrowserWindow.fromWebContents(event.sender));
    if (settings && settings.root) res = await jobFolder.open(n, card);
  }
  return res.ok ? res : { ...res, message: failureMessage(res) };
});
ipcMain.handle('chat:load-older', () => chat.loadOlder());
ipcMain.handle('chat:select-person', (_event, id) => chat.selectPerson(id));
ipcMain.handle('chat:send', (_event, text, files, opts) =>
  chat.send(text, cleanOutgoingFiles(files), opts && typeof opts === 'object' ? opts : {})
);
ipcMain.handle('chat:close-question', (_event, id) => chat.closeQuestion(id));
// The ! in a one-to-one chat: ask the person on screen for their attention.
ipcMain.handle('chat:attention', () => chat.sendAttention());
// Rooms (2026-10-07). The server decides who may make or manage one; these
// only pass the window's answers on, as plain values.
const roomId = (id) => (typeof id === 'string' ? id : '');
const plainObject = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? JSON.parse(JSON.stringify(o)) : {});
ipcMain.handle('chat:room-create', (_event, input) => chat.createRoom(plainObject(input)));
ipcMain.handle('chat:room-get', (_event, id) => chat.getRoom(roomId(id)));
ipcMain.handle('chat:room-update', (_event, id, changes) => chat.updateRoom(roomId(id), plainObject(changes)));
ipcMain.handle('chat:room-add', (_event, id, identityId) => chat.addRoomMember(roomId(id), roomId(identityId)));
ipcMain.handle('chat:room-remove', (_event, id, identityId) => chat.removeRoomMember(roomId(id), roomId(identityId)));
ipcMain.handle('chat:room-mute', (_event, id, muted) => chat.muteRoom(roomId(id), muted === true));
ipcMain.handle('chat:task-labels', () => chat.loadTaskLabels());
// Files in chat (chat-files.js). Every argument comes from a renderer, so it
// is checked here rather than trusted.
ipcMain.handle('chat:open-file', (_event, file) => runFileAction(() => chatFiles.open(attachmentArg(file))));
ipcMain.handle('chat:save-file', (_event, file) =>
  runFileAction(() => chatFiles.save(attachmentArg(file), chatWindow))
);
ipcMain.handle('chat:view-image', (_event, file) => {
  openImageViewer(attachmentArg(file));
});
// The viewer page says when it can listen; the picture is sent then (and
// directly on later clicks, since the window is reused).
ipcMain.on('viewer:ready', (event) => {
  if (!viewerWindow || event.sender !== viewerWindow.webContents) return;
  viewerReady = true;
  if (viewerFile) viewerWindow.webContents.send('viewer:show', viewerFile);
});
ipcMain.on('viewer:close', (event) => {
  if (viewerWindow && event.sender === viewerWindow.webContents) viewerWindow.close();
});
ipcMain.handle('viewer:save-file', (_event, file) =>
  runFileAction(() => chatFiles.save(attachmentArg(file), viewerWindow))
);
ipcMain.handle('chat:clipboard-files', () => chatFiles.clipboardFiles());
ipcMain.handle('chat:read-clipboard-file', (_event, filePath) =>
  typeof filePath === 'string' ? chatFiles.readClipboardFile(filePath) : null
);
// Highlighted text, or a double-clicked message, from the chat thread (1.0.61).
// Only the chat window may ask, and only for plain text.
ipcMain.handle('chat:copy-text', (event, text) => {
  if (!chatWindow || chatWindow.isDestroyed() || event.sender !== chatWindow.webContents) return false;
  const words = chatCopy.selectionText(text);
  if (!words) return false;
  clipboard.writeText(words);
  return true;
});
ipcMain.handle('chat:retry', () => chat.pollNow());
// Calls (calls.js). Only the person's id and voice-or-video come from the
// window; who they are and whether they can be called is checked there.
ipcMain.handle('chat:call-start', (_event, identityId, video) =>
  calls.start(typeof identityId === 'string' ? identityId : '', video === true)
);
ipcMain.handle('chat:call-focus', () => calls.focus());
// A call in a room (up to five people): starts one, or joins the one going.
ipcMain.handle('chat:room-call-start', (_event, conversationId, video) =>
  calls.startRoom(typeof conversationId === 'string' ? conversationId : '', video === true)
);
// "Check microphone and camera", before any call.
ipcMain.handle('chat:device-test', () => calls.openDeviceTest());
ipcMain.handle('chat:sign-in', () => {
  if (chatConfig) openPortal(chatConfig.portal);
});

// Tasks. The window asks; tasks.js does the talking to Controller. The picker
// only opens it and shows the overdue count.
ipcMain.handle('tasks:open', () => openTasks());
ipcMain.handle('tasks:badge', () => tasksBadge());
// Upcoming leave, soonest first, for the strip at the top of the picker.
ipcMain.handle('leave:upcoming', () => leave.upcoming());
ipcMain.handle('leave:open-list', () => leave.openLeaveList());
// The Calendar window: opened from the picker, fed a range of days at a time.
ipcMain.handle('calendar:open', () => openCalendar());
ipcMain.handle('calendar:enabled', () => leave.hasCalendar());
ipcMain.handle('calendar:range', (_event, from, to) => leave.calendarRange(from, to));
ipcMain.handle('tasks:get', () => tasks.snapshot());
ipcMain.handle('tasks:act', (_event, action) =>
  tasks.act(action && typeof action === 'object' ? JSON.parse(JSON.stringify(action)) : null)
);
ipcMain.handle('tasks:archived', (_event, kind, open) => tasks.loadArchived(String(kind || ''), open !== false));
ipcMain.handle('tasks:search-jobs', (_event, q) => tasks.searchJobs(typeof q === 'string' ? q : ''));
ipcMain.handle('tasks:clear-error', () => tasks.clearError());
ipcMain.handle('tasks:retry', () => tasks.pollNow());
ipcMain.handle('tasks:sign-in', () => {
  if (tasksConfig) openPortal(tasksConfig.portal);
});
// The Today tab's "Copy subject": only the Tasks window may ask, only for
// plain text, at most 500 characters (today-rules.copyText).
ipcMain.handle('tasks:copy-text', (event, text) => {
  if (!tasksWindow || tasksWindow.isDestroyed() || event.sender !== tasksWindow.webContents) return false;
  const words = todayRules.copyText(text);
  if (!words) return false;
  clipboard.writeText(words);
  return true;
});
// The Today tab's "Open in Outlook": the window sends a row's id, never an
// address. The link comes from today.js's own copy of the list and is
// checked again here before the default browser is asked to open it.
ipcMain.handle('tasks:today-open-email', (event, itemId) => {
  if (!tasksWindow || tasksWindow.isDestroyed() || event.sender !== tasksWindow.webContents) return false;
  if (typeof itemId !== 'string' || !itemId) return false;
  const link = tasks.todayOutlookLink(itemId);
  if (!todayRules.isOutlookLink(link)) return false;
  shell.openExternal(link);
  return true;
});

ipcMain.handle('settings:get', () => store.getSettings());

ipcMain.handle('settings:set-muted', (_event, portalId, muted) => {
  const next = store.setMuted(portalId, muted);
  // Muting changes the badge total, so the tray has to catch up immediately.
  refreshTrayTooltip();
  refreshTrayMenu();
  return next;
});

ipcMain.handle('settings:set-quiet-hours', (_event, from, to) =>
  store.setQuietHours(from, to)
);

// Job folders: { root, chosen, libraries }.
ipcMain.handle('settings:jobs-root', () => jobFolder.settings());
ipcMain.handle('settings:choose-jobs-root', () => jobFolder.chooseRoot(pickerWindow));
ipcMain.handle('settings:clear-jobs-root', () => jobFolder.clearRoot());

// Version + update state for the picker's footer.
ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  update: updater.snapshot()
}));

ipcMain.handle('update:check', () => {
  updater.check({ manual: true });
});

// "Restart now" from the footer. On an unsigned macOS build there is nothing
// to install, so the same button hands over the download page instead.
ipcMain.handle('update:install', () => {
  const u = updater.snapshot();
  if (u.status === 'ready') {
    updater.quitAndInstall();
  } else if (u.status === 'manual') {
    shell.openExternal(updater.RELEASES_PAGE);
  }
});

// ---------------------------------------------------------------------------
// Single-instance lock: launching the app twice just refocuses the picker.
// ---------------------------------------------------------------------------
// A developer's second Launcher (its own settings folder) runs alongside.
const gotLock = DEV_USERDATA ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // Launched again — from the Start menu, a shortcut, or chat's pinned taskbar
  // button (which asks for chat).
  app.on('second-instance', (_event, argv) => {
    if (argv.includes(OPEN_CHAT_ARG) && chatConfig) openChat();
    else if (argv.includes(OPEN_TASKS_ARG) && tasksConfig) openTasks();
    else showPicker();
  });

  app.whenReady().then(() => {
    const cfg = loadConfig();
    allPortals = cfg.portals;
    portals = visiblePortals(allPortals, []);
    refreshLocalPortals().catch(() => {});
    quickNote = cfg.quickNote;
    chatConfig = cfg.chat;
    tasksConfig = cfg.tasks;
    leaveConfig = cfg.leave;
    createTray();

    // Keep the tray menu and the picker footer in step with the updater.
    updater.onUpdateStatus((snapshot) => {
      refreshTrayMenu();
      if (pickerWindow && !pickerWindow.isDestroyed()) {
        pickerWindow.webContents.send('update:changed', snapshot);
      }
    });
    updater.init();

    // The launcher's own pop-up cards. Set up first: everything below raises them.
    popup.init();
    attention.init();

    // Poll the portals that offer a summary route and raise notifications for
    // anything new. Clicking a notification opens that portal at the record.
    notifications.onChanged((snapshot) => {
      refreshTrayTooltip();
      refreshTrayMenu();
      app.setBadgeCount(notifications.totalBadge() + chat.unreadTotal()); // macOS dock; no-op on Windows
      if (pickerWindow && !pickerWindow.isDestroyed()) {
        pickerWindow.webContents.send('notifications:changed', snapshot);
      }
    });
    notifications.init({
      portals,
      openPortalAt: (portalId, url) => openPortal(portalId, url),
      // The task reminder lands in the Tasks window on Re-plan (the overdue
      // ones, one at a time) for the people who have that window.
      openTaskReminder: (portalId) => {
        if (!tasksConfig || tasksConfig.portal !== portalId || !tasks.isAdmin()) return false;
        openTasks('replan');
        return true;
      }
    });

    // Chat: same session, same cookie. Its state goes to the chat window in
    // full and to the picker for its unread badge.
    chat.onChanged((snapshot) => {
      refreshTrayTooltip();
      refreshTrayMenu();
      refreshChatTray();
      app.setBadgeCount(notifications.totalBadge() + chat.unreadTotal());
      if (chatWindow && !chatWindow.isDestroyed()) {
        chatWindow.webContents.send('chat:changed', snapshot);
      }
      if (pickerWindow && !pickerWindow.isDestroyed()) {
        pickerWindow.webContents.send('chat:badge-changed', chatBadge());
      }
    });
    chat.init({
      portals,
      config: chatConfig,
      openChat: (conversationId) => openChat(conversationId),
      newerVersion: () => updater.snapshot().newVersion
    });
    createChatTray();

    // Calls ride on chat: its requests (and so its cookie), its sync for the
    // ring, its conversations for the "call" line.
    calls.init({
      request: chat.request,
      chatSnapshot: () => chat.snapshot(),
      openChatAt: (conversationId) => openChat(conversationId),
      refreshConversation: (conversationId, otherId) => chat.reloadConversation(conversationId, otherId)
    });
    chat.setCallHooks({
      summary: () => calls.summary(),
      onSync: (info) => calls.onSync(info),
      onCallMessage: (m) => calls.onCallMessage(m)
    });
    calls.onChanged(() => {
      chat.emit();
      updater.callStateChanged(); // an update held back by the call can go now
    });
    updater.setCallCheck(() => calls.busy());
    if (DEV_AUTOTEST) {
      require('./call-autotest').start({ role: DEV_AUTOTEST, chat, calls, openChat });
    }
    // Developers only: open every kind of window and screenshot it
    // (scripts/startup-check.js), to prove an Electron upgrade broke nothing.
    if (DEV && process.env.ACOMS_LAUNCHER_STARTUP_CHECK) {
      setTimeout(() => {
        require('./dev-startup-check').run({ showPicker, openChat, openTasks, openCalendar, openImageViewer, popup, calls });
      }, 1500);
    }

    // Tasks: same session, same cookie. Its state goes to the Tasks window in
    // full; the tray icon and menu follow its overdue count.
    let tasksMenuState = '';
    tasks.onChanged((snapshot) => {
      refreshTasksTray();
      const menuState = `${tasks.isAdmin()}:${tasks.overdueCount()}`;
      if (menuState !== tasksMenuState) {
        tasksMenuState = menuState;
        refreshTrayMenu();
        if (pickerWindow && !pickerWindow.isDestroyed()) {
          pickerWindow.webContents.send('tasks:badge-changed', tasksBadge());
        }
      }
      if (tasksWindow && !tasksWindow.isDestroyed()) {
        tasksWindow.webContents.send('tasks:changed', snapshot);
      }
    });
    tasks.init({ portals, config: tasksConfig, openToday: () => openTasks('tab:today') });

    // Leave: a card with Approve / Reject for the approver a request is
    // flagged to, and a card back to the person with the answer. Its own
    // feed, so it does not depend on the task pop-up switch (as chat).
    leave.onUpcomingChanged((upcoming) => {
      if (pickerWindow && !pickerWindow.isDestroyed()) {
        pickerWindow.webContents.send('leave:upcoming-changed', upcoming);
      }
    });
    leave.init({
      portals,
      config: leaveConfig,
      openPortalAt: (portalId, url) => openPortal(portalId, url)
    });

    // Start with the computer (on unless switched off in the tray). Started
    // that way, stay in the tray rather than opening the picker.
    autostart.init();
    if (process.argv.includes(OPEN_CHAT_ARG) && chatConfig) openChat();
    else if (process.argv.includes(OPEN_TASKS_ARG) && tasksConfig) openTasks();
    else if (!autostart.launchedAtStartup() && !DEV_AUTOTEST) showPicker();

    // Clicking the Dock icon (macOS) re-opens the picker.
    app.on('activate', () => {
      showPicker();
    });
  });

  // A call in progress is ended properly first (the other side is told at
  // once, and the server gets the numbers), then the quit carries on.
  let quittingAfterCall = false;
  app.on('before-quit', (event) => {
    if (!quittingAfterCall && calls.busy()) {
      event.preventDefault();
      quittingAfterCall = true;
      calls.shutdown().finally(() => app.quit());
      return;
    }
    if (chatTray && !chatTray.isDestroyed()) chatTray.destroy();
    if (tasksTray && !tasksTray.isDestroyed()) tasksTray.destroy();
    tasks.dispose();
    leave.dispose();
    updater.dispose();
    notifications.dispose();
    chat.dispose();
    popup.dispose();
    attention.dispose();
  });
}

// Closing every window should NOT quit the app: on macOS the Dock icon stays
// usable, and on Windows/Linux the tray icon keeps the picker summonable.
// Quitting is explicit — Cmd+Q on macOS, the tray menu's Quit on Windows.
app.on('window-all-closed', () => {});
