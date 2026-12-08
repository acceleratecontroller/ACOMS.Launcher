'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// The call window's whole reach into the app. It is told the call's state and
// the other side's set-up messages, and says what the person did. Like chat,
// it never talks to the server itself: the main process does (calls.js).
contextBridge.exposeInMainWorld('acomsCall', {
  // { state, role, other, video, words, detail, peerReady, iceServers, relay,
  //   connectedAt, callId, devices, platform, autotest }
  onState: (callback) => {
    ipcRenderer.on('call:state', (_event, state) => callback(state));
  },
  // [{ kind, payload }] from the other Launcher, in order. In a room call each
  // also carries from and fromSession (who sent it).
  onSignals: (callback) => {
    ipcRenderer.on('call:signals', (_event, signals) => callback(signals));
  },
  // { cmd, ... } from the main process (the app is quitting; the dev autopilot).
  onCommand: (callback) => {
    ipcRenderer.on('call:command', (_event, command) => callback(command));
  },
  ready: () => ipcRenderer.send('call:ready'),

  answer: (withVideo) => ipcRenderer.send('call:answer', withVideo === true),
  hangup: () => ipcRenderer.send('call:hangup'),
  failed: () => ipcRenderer.send('call:failed'),
  remoteBye: () => ipcRenderer.send('call:remote-bye'),
  close: () => ipcRenderer.send('call:close'),
  openChat: () => ipcRenderer.send('call:open-chat'),

  // to: { id, session } in a room call (who the message is for); nothing in a
  // call with one person.
  signal: (kind, payload, to) => ipcRenderer.send('call:signal', kind, payload, to || null),
  connected: (info) => ipcRenderer.send('call:connected', info),
  stats: (info) => ipcRenderer.send('call:stats', info),

  // kind: 'mic' | 'speaker' | 'camera'; device: { id, label } or null.
  saveDevice: (kind, device) => ipcRenderer.invoke('call:save-device', kind, device),
  // [{ id, name, kind: 'screen'|'window', thumb }]. kind: 'screen' | 'window';
  // withThumbs: false for names only (instant), true for small pictures.
  sources: (kind, withThumbs) => ipcRenderer.invoke('call:sources', kind, withThumbs === true),
  pickSource: (id) => ipcRenderer.invoke('call:pick-source', id),
  // 'granted' | 'denied' | 'restricted' | 'not-determined' (always granted
  // off macOS). kind: 'microphone' | 'camera' | 'screen'.
  mediaAccess: (kind) => ipcRenderer.invoke('call:media-access', kind),

  // Dev only: the autopilot's report (ignored in a packaged build).
  autotestReport: (report) => ipcRenderer.send('call:autotest-report', report)
});
