'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// The chat window's whole reach into the app. It can ask for the state, say
// what the person did, and nothing else — it never makes a network request of
// its own, so the page holds no URL, cookie or credential.
contextBridge.exposeInMainWorld('acomsChat', {
  // { status, me, people, conversations, unreadTotal, active, activeMessages,
  //   activeLoading, sendError }
  getState: () => ipcRenderer.invoke('chat:get'),

  // Subscribe to state changes. Returns an unsubscribe function.
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('chat:changed', listener);
    return () => ipcRenderer.removeListener('chat:changed', listener);
  },

  selectConversation: (conversationId) => ipcRenderer.invoke('chat:select-conversation', conversationId),
  selectPerson: (identityId) => ipcRenderer.invoke('chat:select-person', identityId),
  // The page of messages before the oldest one shown; arrives as a state change.
  loadOlder: () => ipcRenderer.invoke('chat:load-older'),
  // A search result: open its conversation scrolled to it ({ id, createdAt }).
  openAt: (conversationId, message) => ipcRenderer.invoke('chat:open-at', conversationId, message),

  // Your own messages. Resolve to { ok, error? }.
  editMessage: (id, text) => ipcRenderer.invoke('chat:edit', id, text),
  deleteMessage: (id) => ipcRenderer.invoke('chat:delete', id),

  // Called on each keystroke; the main process decides when to tell the server.
  typing: () => ipcRenderer.send('chat:typing'),

  // Your chat history. Resolves to { ok, results: [message], error? }.
  search: (q) => ipcRenderer.invoke('chat:search', q),

  // What WIP says about job numbers ["A1174"] — [{ number, found, name, … }].
  jobCards: (numbers) => ipcRenderer.invoke('chat:job-cards', numbers),
  // Open a job's SharePoint folder on this computer. Resolves to { ok } or
  // { ok: false, reason, number, library?, url? } — see job-folder-rules.js.
  openJobFolder: (number) => ipcRenderer.invoke('chat:open-job-folder', number),
  chooseJobsRoot: () => ipcRenderer.invoke('chat:choose-jobs-root'),

  // Resolves to { ok: boolean }; a failure's reason arrives as state.sendError.
  // files: [{ name, type, data: ArrayBuffer }] — uploaded by the main process.
  // opts: { kind: 'text'|'question'|'task', replyToId, task: { dueDate, dueTime, label, job } }.
  send: (text, files, opts) => ipcRenderer.invoke('chat:send', text, files, opts),

  // The ! (1.0.62): ask the person in the open one-to-one chat for their
  // attention. They get the big alert. Resolves to { ok, error? }.
  attention: () => ipcRenderer.invoke('chat:attention'),

  // Close my own important question. Resolves to { ok, error? }.
  closeQuestion: (id) => ipcRenderer.invoke('chat:close-question', id),
  // Rooms (2026-10-07). Each resolves to { ok, room?, error? }. Only a room
  // admin (state.me.canManageRooms) can create or manage; anyone can mute.
  createRoom: (input) => ipcRenderer.invoke('chat:room-create', input),
  getRoom: (id) => ipcRenderer.invoke('chat:room-get', id),
  updateRoom: (id, changes) => ipcRenderer.invoke('chat:room-update', id, changes),
  addRoomMember: (id, identityId) => ipcRenderer.invoke('chat:room-add', id, identityId),
  removeRoomMember: (id, identityId) => ipcRenderer.invoke('chat:room-remove', id, identityId),
  muteRoom: (id, muted) => ipcRenderer.invoke('chat:room-mute', id, muted),

  // The Task Manager's categories (also arrive as state.taskLabels).
  taskLabels: () => ipcRenderer.invoke('chat:task-labels'),

  // A file in a message ({ id, name }): open it with the computer's own app,
  // or save a copy. Resolve to { ok, error? }.
  openFile: (file) => ipcRenderer.invoke('chat:open-file', file),
  // A picture ({ id, name }) in the viewer window, nearly full screen.
  viewImage: (file) => ipcRenderer.invoke('chat:view-image', file),
  saveFile: (file) => ipcRenderer.invoke('chat:save-file', file),

  // Put plain text on the clipboard (1.0.61): what was highlighted in the
  // thread, or a double-clicked message. Resolves to true when it was copied.
  copyText: (text) => ipcRenderer.invoke('chat:copy-text', text),

  // Files copied in Explorer, for a Ctrl+V the paste event didn't carry.
  clipboardFiles: () => ipcRenderer.invoke('chat:clipboard-files'),
  readClipboardFile: (path) => ipcRenderer.invoke('chat:read-clipboard-file', path),

  // Calls (1.0.57): ring someone in a direct message (video: true for a video
  // call). Resolves to { ok, error? }. focusCall brings the call window forward.
  startCall: (identityId, video) => ipcRenderer.invoke('chat:call-start', identityId, video === true),
  focusCall: () => ipcRenderer.invoke('chat:call-focus'),
  // Room calls (1.0.60): start a call in a room, or join the one going.
  startRoomCall: (conversationId, video) => ipcRenderer.invoke('chat:room-call-start', conversationId, video === true),
  // Open the microphone, speaker and camera check (no call needed).
  checkDevices: () => ipcRenderer.invoke('chat:device-test'),

  // Open ACOMS.Controller so the person can sign in again.
  signIn: () => ipcRenderer.invoke('chat:sign-in'),
  retry: () => ipcRenderer.invoke('chat:retry')
});
