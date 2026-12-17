'use strict';

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------
// Person-to-person chat between people who run the launcher. The launcher has
// no server of its own, so the conversations live in ACOMS.Controller and this
// module is the client: it polls one route, keeps what the chat window shows,
// and raises a notification when someone writes to you.
//
// Same trick as notifications.js: requests go out through the app's own
// session, so the Controller login cookie rides along and the launcher never
// handles a credential. That is also how chat knows WHO you are — the server
// says so in every answer. The launcher has never known that before.
//
// Chat is NOT opt-in (Dion, 2026-09-21): having the launcher makes you
// reachable. So this module never consults the mute list or quiet hours that
// govern portal notifications, and there is no setting that switches it off.
//
// What is deliberately NOT here: message text on disk. Conversations are held
// in memory and re-read from the server; nothing of what people say to each
// other is written to launcher-state.json.

const { app, net, powerMonitor } = require('electron');
const popup = require('./popup');
const chatFiles = require('./chat-files');
const { jobLinkBaseFor } = require('./chat-links');
const questions = require('./chat-questions');
const attention = require('./attention');
const attentionRules = require('./attention-rules');
const {
  pollIntervalMs,
  decideMessageToasts,
  unreadWeight,
  messageToastText,
  firstPollToastText,
  mergeMessages
} = require('./chat-rules');

const FIRST_POLL_DELAY_MS = 5 * 1000; // let the picker paint first
const REQUEST_TIMEOUT_MS = 15 * 1000;
// Bound the in-memory "already handled" set; ids only matter for the few
// seconds of overlap the server re-sends.
const HANDLED_MAX = 500;

// status:
//   idle        — not polled yet
//   ok          — answered
//   signIn      — Controller session expired; the person needs to sign in
//   unavailable — this Controller has no chat routes (launcher shipped first)
//   error       — unreachable or a bad response
//   off         — portals.json has no chat block
let status = 'idle';
let errorMessage = '';

let baseUrl = null;
let syncPath = '/api/chat/sync';
let jobLinkBase = null; // where an A-number in a message links to (chat-links.js)
let openChatWindow = null; // injected by main.js: (conversationId) => void
// Calls (calls.js), injected by main.js so chat does not depend on it:
//   summary()           who I am in a call with, for the thread header
//   onSync({ me, calls }) the calls ringing for me, every sync
//   onCallMessage(m)    a "call" line arrived (a missed call pops up)
let callHooks = { summary: () => null, onSync: () => {}, onCallMessage: () => {} };
let updateVersion = () => null; // injected by main.js: a newer version the updater found

let me = null;
let people = [];
let conversations = [];
let cursor = null;
let firstPollDone = false;

// What the chat window is showing. `active` is either an existing conversation
// or a person not yet written to (the conversation is created by the first
// message, so there is nothing to select until then).
let active = null; // { conversationId } | { toIdentityId }
let activeMessages = [];
let activeLoading = false;
// The messages before the ones loaded (Dion 2026-12-17: the window only ever
// held the newest 50). Scrolling up asks for a page at a time, back to the
// first message. `threadSeq` goes up each time a thread is opened, so a page
// for the last one never lands in this one.
let older = { hasMore: false, loading: false, failed: false };
let threadSeq = 0;
let sendError = '';
let sending = ''; // "Sending 2 files…" while an upload is under way
// A search result opened: the message to scroll to and flash once.
let highlightId = null;
// Important questions still open in any of my conversations, both ways
// (sync sends the whole list every poll), and the categories the Task
// Manager uses, for task mode.
let openQuestions = [];
// Live calls in my rooms (2026-12-09), for the room header's Join button.
let roomCalls = [];
let taskLabels = [];
let nagShown = {}; // question id -> hour last nagged for (chat-questions.js)

let windowOpen = false;
let windowFocused = false;

let timer = null;
let polling = false;
let listeners = [];
const handledIds = new Set();

function snapshot() {
  return {
    status,
    errorMessage,
    me,
    people,
    conversations,
    unreadTotal: unreadTotal(),
    active,
    activeMessages,
    activeLoading,
    older,
    sendError,
    sending,
    highlightId,
    jobLinkBase,
    openQuestions,
    taskLabels,
    // For "who is on an old Launcher": the newest version this PC knows of.
    versions: [app.getVersion(), updateVersion()],
    // { state, withId, conversationId } — the call this Launcher is on, if any.
    call: callHooks.summary(),
    // Live calls in my rooms: [{ id, conversationId, video, members, max }].
    roomCalls
  };
}

function emit() {
  const snap = snapshot();
  for (const fn of listeners) {
    try {
      fn(snap);
    } catch (err) {
      console.error('chat listener failed:', err.message);
    }
  }
}

function onChanged(fn) {
  listeners.push(fn);
  fn(snapshot());
  return () => {
    listeners = listeners.filter((f) => f !== fn);
  };
}

// A quiet room counts only its @mentions here; its wormhole shows the rest.
function unreadTotal() {
  return conversations.reduce((n, c) => n + unreadWeight(c), 0);
}

// ── Requests ───────────────────────────────────────────────────────────────

// Returns { ok: true, data } or { ok: false, state, message }.
async function request(path, { method = 'GET', body } = {}) {
  if (!baseUrl) return { ok: false, state: 'off', message: '' };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await net.fetch(new URL(path, baseUrl).toString(), {
      method,
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // A login redirect must stay visible as a redirect — see notifications.js
      // for why this arrives as an opaque redirect with status 0.
      redirect: 'manual',
      signal: controller.signal
    });

    const isRedirect =
      res.type === 'opaqueredirect' || res.status === 0 || (res.status >= 300 && res.status < 400);
    if (isRedirect || res.status === 401) return { ok: false, state: 'signIn', message: '' };

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (!res.ok) {
      return {
        ok: false,
        state: 'error',
        httpStatus: res.status,
        message: (data && data.error) || `HTTP ${res.status}`,
        // Calls read the body of a refusal: 409 { code: "busy" | "incoming" | "gone", call }.
        data
      };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, state: 'error', message: (err && err.message) || 'unreachable' };
  } finally {
    clearTimeout(timeout);
  }
}

// ── Notifications ──────────────────────────────────────────────────────────

// The launcher's own pop-up card, not an OS notification — see popup.js.
function toast(text) {
  if (!text) return;
  popup.show({
    kind: 'chat',
    label: 'ACOMS Chat',
    title: text.title,
    body: text.body,
    // One card per conversation: a second message from the same person
    // replaces their card rather than stacking another under it.
    key: `chat:${text.conversationId}`,
    // Stays until clicked or dismissed. It used to fade after 9 seconds, so a
    // message that arrived while you looked elsewhere was a beep and nothing
    // (Dion, 2026-09-25: "i can hear it but the pop up isn't working ... it's
    // supposed to pop up and not go away till you click").
    sticky: true,
    onClick: () => {
      if (openChatWindow) openChatWindow(text.conversationId);
    }
  });
}

// Important questions asked of me nag every hour until answered (Dion,
// 2026-10-07: "persistent every hour"). One card for all of them, its own
// kind so clicking into chat doesn't clear it — it goes when they're answered.
function nagAboutQuestions() {
  if (!me) return;
  const decision = questions.decideNag({
    openQuestions,
    meId: me.identityId,
    nowMs: Date.now(),
    shown: nagShown
  });
  nagShown = decision.shown;
  if (decision.clear) {
    popup.dismissKey('chat-questions');
    return;
  }
  if (!decision.show) return;
  const { conversationId, message } = decision.show;
  popup.show({
    kind: 'question',
    label: 'ACOMS Chat',
    title: decision.show.title,
    body: decision.show.body,
    key: 'chat-questions',
    badge: '?',
    sticky: true,
    onClick: () => {
      if (openChatWindow) openChatWindow(conversationId);
      selectConversation(conversationId, { at: message });
    }
  });
}

function rememberHandled(ids) {
  for (const id of ids) handledIds.add(id);
  // Sets keep insertion order, so the oldest ids are the first ones out.
  while (handledIds.size > HANDLED_MAX) handledIds.delete(handledIds.values().next().value);
}

// ── Polling ────────────────────────────────────────────────────────────────

function schedule(delay) {
  clearTimeout(timer);
  if (status === 'off') return;
  timer = setTimeout(poll, delay ?? pollIntervalMs({ windowOpen, windowFocused, status }));
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    const res = await request(syncPath, {
      method: 'POST',
      // rooms: this Launcher knows rooms (2026-10-07). Without it the server
      // leaves them out, so an older one can't toast every room message.
      // calls: this Launcher can take calls (1.0.57). The server then sends the
      // calls ringing for me, and tells everyone else I can be called.
      body: { since: cursor, idleSeconds: idleSeconds(), appVersion: app.getVersion(), rooms: true, calls: true }
    });

    if (!res.ok) {
      // A Controller without the chat routes answers 404 (or 405). That is "not
      // switched on yet", which is worth telling apart from "broken".
      status =
        res.state === 'error' && (res.httpStatus === 404 || res.httpStatus === 405)
          ? 'unavailable'
          : res.state;
      errorMessage = res.message || '';
      emit();
      return;
    }

    const data = res.data || {};
    status = 'ok';
    errorMessage = '';
    me = data.me || me;
    people = Array.isArray(data.people) ? data.people : [];
    conversations = Array.isArray(data.conversations) ? data.conversations : [];
    if (typeof data.cursor === 'string') cursor = data.cursor;

    if (Array.isArray(data.openQuestions)) {
      openQuestions = data.openQuestions;
      nagAboutQuestions();
    }

    const incoming = Array.isArray(data.incoming) ? data.incoming : [];
    const activeId = active && active.conversationId ? active.conversationId : null;

    try {
      roomCalls = Array.isArray(data.roomCalls) ? data.roomCalls : [];
      callHooks.onSync({ me, calls: data.calls, roomCalls });
    } catch (err) {
      console.error('calls sync hook failed:', err.message);
    }

    if (!firstPollDone) {
      firstPollDone = true;
      if (!(windowOpen && windowFocused)) toast(firstPollToastText(conversations));
    } else {
      const decision = decideMessageToasts({
        incoming,
        handledIds,
        activeConversationId: activeId,
        windowFocused: windowOpen && windowFocused,
        conversations,
        meId: me && me.identityId
      });
      rememberHandled(decision.handled);
      toast(messageToastText(decision.toast));
      // Someone pressed the ! for me: the big alert, one per person.
      for (const m of decision.attention) {
        attention.show({
          key: m.senderId,
          name: m.senderName || 'Someone',
          time: new Date(m.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
          onOpen: () => {
            if (openChatWindow) openChatWindow(m.conversationId);
          }
        });
      }
      // A call line never pops up as a message; a missed call has its own card.
      for (const m of decision.calls) {
        try {
          callHooks.onCallMessage(m);
        } catch (err) {
          console.error('calls message hook failed:', err.message);
        }
      }
    }

    // Edited or deleted since the last poll: replaced in place, never toasted.
    const changed = Array.isArray(data.changed) ? data.changed : [];
    if (activeId) {
      const forActive = changed.filter(
        (m) => m.conversationId === activeId && activeMessages.some((x) => x.id === m.id)
      );
      if (forActive.length > 0) activeMessages = mergeMessages(activeMessages, forActive);
    }

    // Anything that arrived for the conversation on screen goes straight in.
    if (activeId) {
      const forActive = incoming.filter((m) => m.conversationId === activeId);
      if (forActive.length > 0) {
        activeMessages = mergeMessages(activeMessages, forActive);
        if (windowOpen && windowFocused) markRead(activeId);
      }
    }

    emit();
  } finally {
    polling = false;
    schedule();
  }
}

// How long since this PC's keyboard or mouse was touched — anywhere, not just
// in the Launcher — so the other side can show "inactive 15m" (Dion,
// 2026-10-07). Null if the OS won't say; the server then records "active".
function idleSeconds() {
  try {
    const s = powerMonitor.getSystemIdleTime();
    return Number.isFinite(s) ? s : null;
  } catch {
    return null;
  }
}

function pollNow() {
  schedule(0);
}

// ── What the chat window asks for ──────────────────────────────────────────

async function markRead(conversationId) {
  const conv = conversations.find((c) => c.id === conversationId);
  if (conv && conv.unread > 0) {
    conv.unread = 0; // optimistic; the next poll is the truth
    emit();
  }
  await request(`/api/chat/conversations/${encodeURIComponent(conversationId)}/read`, {
    method: 'POST',
    body: {}
  });
}

// What the server sends at most: one page of older messages, and one `from`.
const OLDER_PAGE = 100;
const FROM_PAGE = 500;

// opts.at: open the thread AT an older message (a search result) — load from
// its time to now, and flash it once it is drawn.
async function selectConversation(conversationId, opts = {}) {
  if (typeof conversationId !== 'string' || !conversationId) return;
  const seq = ++threadSeq;
  active = { conversationId };
  activeMessages = [];
  activeLoading = true;
  older = { hasMore: false, loading: false, failed: false };
  sendError = '';
  highlightId = opts.at && typeof opts.at.id === 'string' ? opts.at.id : null;
  emit();

  const from = opts.at && typeof opts.at.createdAt === 'string' ? opts.at.createdAt : null;
  const path = `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`;
  const res = await request(from ? `${path}?from=${encodeURIComponent(from)}` : path);
  // The person may have clicked elsewhere while this was in flight.
  if (seq !== threadSeq) return;

  // From an old message to now can be more than the server sends at once:
  // keep asking until it catches up, so there is no hole in the middle.
  let loaded = res.ok ? mergeMessages([], res.data.messages || []) : [];
  let caughtUp = true;
  let page = loaded.length;
  while (from && page >= FROM_PAGE) {
    const next = await request(`${path}?from=${encodeURIComponent(loaded[loaded.length - 1].createdAt)}`);
    if (seq !== threadSeq) return;
    if (!next.ok) {
      caughtUp = false;
      break;
    }
    const had = loaded.length;
    loaded = mergeMessages(loaded, next.data.messages || []);
    page = loaded.length === had ? 0 : (next.data.messages || []).length;
  }

  activeLoading = false;
  if (res.ok) {
    activeMessages = mergeMessages(activeMessages, loaded);
    older = { hasMore: Boolean(res.data.hasMore), loading: false, failed: false };
    if (!caughtUp) sendError = 'Some newer messages did not load. Open this chat again';
    markRead(conversationId);
  } else {
    sendError = res.message || 'Could not load this conversation';
  }
  emit();
}

// The page of messages before the oldest one loaded.
async function loadOlder() {
  if (!active || !active.conversationId || activeLoading || activeMessages.length === 0) return;
  if (!older.hasMore || older.loading) return;
  const seq = threadSeq;
  older = { hasMore: true, loading: true, failed: false };
  emit();

  const before = activeMessages[0].createdAt;
  const res = await request(
    `/api/chat/conversations/${encodeURIComponent(active.conversationId)}/messages?before=${encodeURIComponent(
      before
    )}&limit=${OLDER_PAGE}`
  );
  if (seq !== threadSeq) return;
  if (res.ok) {
    activeMessages = mergeMessages(activeMessages, res.data.messages || []);
    older = { hasMore: Boolean(res.data.hasMore), loading: false, failed: false };
  } else {
    older = { hasMore: true, loading: false, failed: true };
  }
  emit();
}

// Picking a PERSON: open the conversation with them if there is one, otherwise
// a blank thread that the first message will create.
function selectPerson(identityId) {
  if (typeof identityId !== 'string' || !identityId) return;
  const existing = conversations.find(
    (c) => c.kind === 'dm' && (c.with || []).some((p) => p.identityId === identityId)
  );
  if (existing) {
    selectConversation(existing.id);
    return;
  }
  threadSeq += 1;
  active = { toIdentityId: identityId };
  older = { hasMore: false, loading: false, failed: false };
  highlightId = null;
  activeMessages = [];
  activeLoading = false;
  sendError = '';
  emit();
}

// `files`: [{ name, type, data: ArrayBuffer }] from the window — dropped,
// pasted or picked. Each is uploaded first; the message then names them.
// Nothing is cleared from the composer unless the whole message went.
// `opts` — the send mode (Dion 2026-10-07): { kind: 'text'|'question'|'task',
// replyToId, task: { dueDate, dueTime, label, job } }.
async function send(text, files, opts = {}) {
  const body = String(text || '').trim();
  const list = Array.isArray(files) ? files : [];
  if ((!body && list.length === 0) || !active) return { ok: false };
  const kind = opts && (opts.kind === 'question' || opts.kind === 'task') ? opts.kind : 'text';
  const replyToId = opts && typeof opts.replyToId === 'string' ? opts.replyToId : null;
  const task = kind === 'task' && opts.task && typeof opts.task === 'object' ? cleanTask(opts.task) : null;

  const target = active;
  sendError = '';
  sending = list.length > 0 ? `Sending ${list.length === 1 ? 'file' : `${list.length} files`}…` : '';
  emit();

  const attachmentIds = [];
  try {
    for (const f of list) attachmentIds.push(await chatFiles.upload(f));
  } catch (err) {
    sending = '';
    sendError = (err && err.message) || 'A file did not upload';
    emit();
    return { ok: false };
  }

  const res = await request('/api/chat/messages', {
    method: 'POST',
    body: {
      ...(target.conversationId
        ? { conversationId: target.conversationId }
        : { toIdentityId: target.toIdentityId }),
      body,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      ...(kind !== 'text' ? { kind } : {}),
      ...(replyToId ? { replyToId } : {}),
      ...(task ? { task } : {})
    }
  });
  sending = '';

  if (!res.ok) {
    sendError = res.state === 'signIn' ? 'Sign in to ACOMS.Controller to send' : res.message;
    emit();
    return { ok: false };
  }

  const message = res.data;
  rememberHandled([message.id]);
  // My reply to their open question answers it; don't wait a poll to say so.
  if (replyToId) {
    openQuestions = openQuestions.filter((q) => !(q.id === replyToId && me && q.senderId !== me.identityId));
  }
  if (kind === 'question') openQuestions = [...openQuestions, message];
  if (active === target) {
    // A first message has just created the conversation — it has an id now.
    active = { conversationId: message.conversationId };
    activeMessages = mergeMessages(activeMessages, [message]);
  }
  emit();
  pollNow(); // pick the new conversation / ordering up straight away
  return { ok: true };
}

// The ! in a one-to-one chat (attention-rules.js): asks the person on screen
// for their attention. Resolves to { ok, error? }.
async function sendAttention() {
  const target = active;
  if (!target) return { ok: false, error: 'Pick someone first' };
  const conv = target.conversationId ? conversations.find((c) => c.id === target.conversationId) : null;
  if (conv && conv.room) return { ok: false, error: 'Only in a one-to-one chat' };

  const res = await request('/api/chat/messages', {
    method: 'POST',
    body: {
      ...(target.conversationId
        ? { conversationId: target.conversationId }
        : { toIdentityId: target.toIdentityId }),
      body: attentionRules.BODY,
      kind: attentionRules.KIND
    }
  });
  if (!res.ok) {
    return {
      ok: false,
      error: res.state === 'signIn' ? 'Sign in to ACOMS.Controller to send' : res.message || 'That did not send'
    };
  }
  const message = res.data;
  rememberHandled([message.id]);
  if (active === target) {
    active = { conversationId: message.conversationId };
    activeMessages = mergeMessages(activeMessages, [message]);
  }
  emit();
  pollNow();
  return { ok: true };
}

// Only the fields the server takes, in the shapes it takes them.
function cleanTask(t) {
  const out = {};
  if (typeof t.dueDate === 'string') out.dueDate = t.dueDate;
  if (typeof t.dueTime === 'string' && t.dueTime) out.dueTime = t.dueTime;
  if (typeof t.label === 'string' && t.label.trim()) out.label = t.label.trim();
  if (typeof t.job === 'string' && t.job.trim()) out.job = t.job.trim();
  return out;
}

// ── Questions and tasks ─────────────────────────────────────────────────────

// Close my own question — no reason asked (Dion: "it just changes the
// question to a tick and its done").
async function closeQuestion(id) {
  if (typeof id !== 'string') return { ok: false };
  const res = await request(`/api/chat/messages/${encodeURIComponent(id)}/close`, {
    method: 'POST',
    body: {}
  });
  if (!res.ok) return { ok: false, error: res.message || 'Could not close it' };
  openQuestions = openQuestions.filter((q) => q.id !== id);
  applyChanged(res.data);
  return { ok: true };
}

// The Task Manager's categories, for task mode. Asked for when task mode is
// first used, then at most every 10 minutes.
const LABELS_MS = 10 * 60 * 1000;
let labelsAt = 0;
async function loadTaskLabels() {
  if (Date.now() - labelsAt < LABELS_MS && taskLabels.length > 0) return taskLabels;
  const res = await request('/api/chat/task-options');
  if (res.ok && Array.isArray(res.data.labels)) {
    taskLabels = res.data.labels.filter((l) => typeof l === 'string');
    labelsAt = Date.now();
    emit();
  }
  return taskLabels;
}

// ── Edit / delete your own message ─────────────────────────────────────────
// Resolve to { ok, error? }. The server only lets a sender change their own.

function applyChanged(message) {
  if (message && active && active.conversationId === message.conversationId) {
    activeMessages = mergeMessages(activeMessages, [message]);
  }
  emit();
  pollNow(); // the list's last line may have changed
}

async function editMessage(id, text) {
  if (typeof id !== 'string') return { ok: false };
  const res = await request(`/api/chat/messages/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { body: String(text || '') }
  });
  if (!res.ok) return { ok: false, error: res.message || 'Could not save the change' };
  applyChanged(res.data);
  return { ok: true };
}

async function deleteMessage(id) {
  if (typeof id !== 'string') return { ok: false };
  const res = await request(`/api/chat/messages/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) return { ok: false, error: res.message || 'Could not delete it' };
  applyChanged(res.data);
  return { ok: true };
}

// ── Typing ─────────────────────────────────────────────────────────────────
// The window calls this on every keystroke; at most one ping per interval
// goes out. The server lets "typing…" lapse on its own.
const TYPING_PING_MS = 3000;
let lastTypingPing = { conversationId: null, at: 0 };

function typing() {
  if (!active || !active.conversationId || status !== 'ok') return;
  const now = Date.now();
  if (lastTypingPing.conversationId === active.conversationId && now - lastTypingPing.at < TYPING_PING_MS) {
    return;
  }
  lastTypingPing = { conversationId: active.conversationId, at: now };
  request(`/api/chat/conversations/${encodeURIComponent(active.conversationId)}/typing`, {
    method: 'POST',
    body: {}
  });
}

// ── Rooms (Dion 2026-10-07) ────────────────────────────────────────────────
// Making and managing rooms is the room admin's (the server checks; the window
// only offers it when sync says me.canManageRooms). Each resolves to
// { ok, room?, error? } and polls straight after, so the corner updates.

async function roomCall(path, method, body) {
  const res = await request(path, { method, body });
  pollNow();
  if (!res.ok) return { ok: false, error: res.message || 'That didn’t work — try again' };
  return { ok: true, room: res.data };
}

const roomPath = (id) => `/api/chat/rooms/${encodeURIComponent(String(id || ''))}`;

function createRoom(input) {
  return roomCall('/api/chat/rooms', 'POST', input);
}
async function getRoom(id) {
  const res = await request(roomPath(id));
  if (!res.ok) return { ok: false, error: res.message || 'Couldn’t load the room' };
  return { ok: true, room: res.data };
}
function updateRoom(id, changes) {
  return roomCall(roomPath(id), 'PATCH', changes);
}
function addRoomMember(id, identityId) {
  return roomCall(`${roomPath(id)}/members`, 'POST', { identityId });
}
function removeRoomMember(id, identityId) {
  return roomCall(`${roomPath(id)}/members/${encodeURIComponent(String(identityId || ''))}`, 'DELETE');
}
// Any member, for themselves only.
async function muteRoom(id, muted) {
  const conv = conversations.find((c) => c.id === id);
  if (conv) {
    conv.muted = Boolean(muted); // optimistic; the next poll is the truth
    emit();
  }
  const res = await request(`${roomPath(id)}/mute`, { method: 'POST', body: { muted: Boolean(muted) } });
  pollNow();
  return res.ok ? { ok: true } : { ok: false, error: res.message || 'Couldn’t change mute' };
}

// ── Search ─────────────────────────────────────────────────────────────────

async function search(q) {
  const text = String(q || '').trim();
  if (text.length < 2) return { ok: true, results: [] };
  const res = await request(`/api/chat/search?q=${encodeURIComponent(text)}`);
  if (!res.ok) return { ok: false, error: res.message || 'Search failed', results: [] };
  return { ok: true, results: Array.isArray(res.data.results) ? res.data.results : [] };
}

// ── Job cards ──────────────────────────────────────────────────────────────
// What WIP says about an A-number in a message, via Controller. Kept for a
// few minutes so a thread full of A1174 asks once.
const JOB_CACHE_MS = 5 * 60 * 1000;
const jobCache = new Map(); // number -> { at, card }

async function jobCards(numbers) {
  const wanted = (Array.isArray(numbers) ? numbers : [])
    .filter((n) => typeof n === 'string' && /^A\d{3,5}[A-Z]?$/.test(n))
    .slice(0, 10);
  const now = Date.now();
  const missing = wanted.filter((n) => {
    const hit = jobCache.get(n);
    return !hit || now - hit.at > JOB_CACHE_MS;
  });
  if (missing.length > 0) {
    const res = await request(`/api/chat/jobs?n=${encodeURIComponent(missing.join(','))}`);
    if (res.ok && Array.isArray(res.data.jobs)) {
      for (const card of res.data.jobs) jobCache.set(card.number, { at: now, card });
    }
  }
  return wanted.map((n) => (jobCache.get(n) || {}).card).filter(Boolean);
}

// The cached card for a number, for "Open folder" — so the folder path comes
// from Controller, never from the window.
function jobCardFor(number) {
  const hit = jobCache.get(String(number || '').toUpperCase());
  return hit ? hit.card : null;
}

// A call just ended: the "call" line is in its conversation now. Fetch the
// conversation again if it is the one on screen, and sync for the list.
async function reloadConversation(conversationId, otherId) {
  pollNow();
  // A first call to someone made the conversation: show it, not the blank
  // "say hello" thread that was open for them.
  if (active && active.toIdentityId && otherId && active.toIdentityId === otherId && conversationId) {
    selectConversation(conversationId);
    return;
  }
  if (!active || active.conversationId !== conversationId) return;
  const res = await request(`/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`);
  if (!res.ok || !active || active.conversationId !== conversationId) return;
  activeMessages = mergeMessages(activeMessages, res.data.messages || []);
  rememberHandled((res.data.messages || []).map((m) => m.id));
  emit();
}

function setCallHooks(hooks) {
  callHooks = { ...callHooks, ...(hooks || {}) };
}

function setWindowState({ open, focused }) {
  const wasWatching = windowOpen && windowFocused;
  windowOpen = Boolean(open);
  windowFocused = Boolean(open && focused);

  // Coming back to the window IS reading what is on screen.
  if (!wasWatching && windowOpen && windowFocused && active && active.conversationId) {
    markRead(active.conversationId);
  }
  // Clicking into chat clears its pop-ups (Dion, 2026-09-25: "if there is a
  // notification on your screen and you click into the chat that notification
  // goes away") - whoever they were from; unread still shows in the list.
  if (!wasWatching && windowOpen && windowFocused) popup.dismissKind('chat');
  // The interval depends on these, so don't sit out the old, slower one.
  if (status === 'ok' || status === 'idle') pollNow();
}

// ── Lifecycle ──────────────────────────────────────────────────────────────

function init({ portals, config, openChat, newerVersion }) {
  openChatWindow = openChat;
  if (typeof newerVersion === 'function') updateVersion = newerVersion;

  const portal = config && portals.find((p) => p.id === config.portal);
  if (!portal) {
    status = 'off';
    emit();
    return;
  }
  baseUrl = portal.url;
  jobLinkBase = jobLinkBaseFor(config.jobs, portals);
  if (typeof config.sync === 'string') syncPath = config.sync;
  chatFiles.init({ request, baseUrl: () => baseUrl });

  schedule(FIRST_POLL_DELAY_MS);
}

function dispose() {
  clearTimeout(timer);
  timer = null;
  listeners = [];
}

module.exports = {
  init,
  request,
  emit,
  setCallHooks,
  reloadConversation,
  dispose,
  snapshot,
  onChanged,
  unreadTotal,
  pollNow,
  selectConversation,
  selectPerson,
  loadOlder,
  send,
  sendAttention,
  editMessage,
  deleteMessage,
  closeQuestion,
  loadTaskLabels,
  typing,
  search,
  jobCards,
  jobCardFor,
  createRoom,
  getRoom,
  updateRoom,
  addRoomMember,
  removeRoomMember,
  muteRoom,
  setWindowState
};
