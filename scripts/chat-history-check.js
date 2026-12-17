'use strict';

// Scrolls a long conversation back to its first message, in the real chat
// window against the fake Controller. Nothing here touches the real servers.
//
//   npx electron scripts/chat-history-check.js
//
// Checks: the window opens on the newest messages, scrolling up loads the rest
// with nothing missing, what you were reading does not move when older ones
// (or a new one) arrive, a failed page offers "Try again", and a message from
// far back opens with no hole between it and the newest.

const os = require('os');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { startFake } = require('../test/fake-controller');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'chat-history-')));

const TOTAL = 1250;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function main() {
  const fake = await startFake({
    people: [
      { identityId: 'a', name: 'Dion Test', port: 0 },
      { identityId: 'b', name: 'JD Test', port: 0 }
    ]
  });
  const { book, ports } = fake;
  const conv = book.dmBetween('a', 'b');
  const start = Date.now() - TOTAL * 60 * 1000;
  const add = (i, at) => {
    const m = book.addMessage({ conversationId: conv.id, senderId: i % 3 ? 'b' : 'a', body: `Message number ${i}.` });
    m.createdAt = new Date(at).toISOString();
    return m;
  };
  for (let i = 1; i <= TOTAL; i += 1) add(i, start + i * 60 * 1000);
  conv.readAt.a = new Date().toISOString();

  const chat = require('../src/chat');
  const win = new BrowserWindow({
    width: 900,
    height: 700,
    webPreferences: {
      preload: path.join(__dirname, '../src/chat-preload.js'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false
    }
  });
  ipcMain.handle('chat:get', () => chat.snapshot());
  ipcMain.handle('chat:select-conversation', (_e, id) => chat.selectConversation(id));
  ipcMain.handle('chat:open-at', (_e, id, at) => chat.selectConversation(id, { at }));
  ipcMain.handle('chat:load-older', () => chat.loadOlder());
  ipcMain.handle('chat:job-cards', () => []);
  chat.onChanged((s) => win.webContents.send('chat:changed', s));
  await win.loadFile(path.join(__dirname, '../src/chat.html'));
  chat.init({
    portals: [{ id: 'controller', name: 'Controller', url: `http://127.0.0.1:${ports.a}` }],
    config: { portal: 'controller', sync: '/api/chat/sync' },
    openChat: () => {}
  });

  const page = (js) => win.webContents.executeJavaScript(js);
  const look = () =>
    page(`(() => {
      const box = document.getElementById('messages');
      const nodes = [...box.querySelectorAll('[data-id]')];
      const top = box.getBoundingClientRect().top;
      const seen = nodes.find((n) => n.getBoundingClientRect().bottom > top);
      const older = box.querySelector('.older');
      return {
        count: nodes.length,
        numbers: nodes.map((n) => Number((n.textContent.match(/Message number (\\d+)\\./) || [])[1])),
        fromBottom: box.scrollHeight - box.scrollTop - box.clientHeight,
        seen: seen ? { id: seen.dataset.id, offset: Math.round(seen.getBoundingClientRect().top - top) } : null,
        older: older ? older.textContent : null
      };
    })()`);
  const placeOf = (id) =>
    page(`(() => { const b = document.getElementById('messages');
      const n = b.querySelector('[data-id="${id}"]');
      return n ? Math.round(n.getBoundingClientRect().top - b.getBoundingClientRect().top) : null; })()`);
  const until = async (fn, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v || Date.now() > end) return v;
      await wait(50);
    }
  };

  await until(() => chat.snapshot().status === 'ok');
  await chat.selectConversation(conv.id);
  await wait(300);
  let v = await look();
  check('opens on the newest 50, at the bottom', v.count === 50 && v.fromBottom < 5, `${v.count} shown`);

  // A new message while reading back must not move the page.
  await page(`document.getElementById('messages').scrollTop = 400`);
  await wait(200);
  let held = (await look()).seen;
  book.addMessage({ conversationId: conv.id, senderId: 'b', body: `Message number ${TOTAL + 1}.` });
  chat.pollNow();
  await until(() => chat.snapshot().activeMessages.length === 51);
  await wait(200);
  check('a new message does not move what you are reading', Math.abs((await placeOf(held.id)) - held.offset) <= 2);

  // One page that fails.
  fake.failNextOlder = true;
  await page(`document.getElementById('messages').scrollTop = 50`);
  await until(() => chat.snapshot().older.failed);
  await wait(150);
  check('a failed page says so', /Try again/.test((await look()).older || ''));
  await page(`document.querySelector('.older__btn').click()`);
  await until(() => chat.snapshot().activeMessages.length > 51);
  check('Try again loads it', chat.snapshot().activeMessages.length === 151);

  let moved = 0;
  for (let i = 0; i < 40 && chat.snapshot().older.hasMore; i += 1) {
    const had = chat.snapshot().activeMessages.length;
    await page(`document.getElementById('messages').scrollTop = 60`);
    held = (await look()).seen;
    await until(() => chat.snapshot().activeMessages.length > had && !chat.snapshot().older.loading);
    await wait(150);
    if (Math.abs((await placeOf(held.id)) - held.offset) > 2) moved += 1;
  }
  v = await look();
  check('scrolling up reaches the first message', v.numbers[0] === 1, `first shown is ${v.numbers[0]}`);
  check('nothing missing, nothing twice', v.numbers.length === TOTAL + 1 && v.numbers.every((n, i) => n === i + 1), `${v.count}`);
  check('the page never jumps as older ones load', moved === 0, `${moved} jumps`);
  check('says when there is nothing earlier', v.older === 'Nothing earlier than this', v.older);

  // A search result from far back.
  const early = book.messages[99];
  await chat.selectConversation(conv.id, { at: { id: early.id, createdAt: early.createdAt } });
  await wait(400);
  v = await look();
  const whole = v.numbers.every((n, i) => i === 0 || n === v.numbers[i - 1] + 1);
  check('an old search result opens with no hole up to now', whole && v.numbers[v.numbers.length - 1] === TOTAL + 1, `${v.numbers[0]} to ${v.numbers[v.numbers.length - 1]}`);
  const at = await placeOf(early.id);
  check('and the message it found is on screen', at !== null && at >= 0 && at < 700, `${at}px down`);

  if (process.env.SHOT) {
    await page(`document.getElementById('messages').scrollTop = 0`);
    await wait(800);
    await page(`document.getElementById('messages').scrollTop = 0`);
    await wait(500);
    fs.writeFileSync(process.env.SHOT, (await win.webContents.capturePage()).toPNG());
  }
  chat.dispose();
  await fake.close().catch(() => {});
}

app.whenReady().then(main).catch((err) => {
  failed += 1;
  console.error(err);
}).finally(() => app.exit(failed ? 1 : 0));
