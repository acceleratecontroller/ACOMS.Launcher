'use strict';

// Pure: what goes on the clipboard from the chat thread. Loaded by chat.html as
// a plain script (window.acomsChatCopy) and by the tests through require.
//
// Dion, 2026-12-10: "if you highlight text in the chat app it auto copies what
// you've selected to your clipboard ready to ctrl v somewhere else ... and if
// you double click a chat box it copies everything in it".

(function (root) {
  // The most the clipboard is handed in one go; a chat message is far smaller.
  const MAX_CHARS = 100000;

  // Highlighted text worth copying, or '' (nothing but spaces is not).
  function selectionText(raw) {
    if (typeof raw !== 'string' || raw.trim() === '') return '';
    return raw.slice(0, MAX_CHARS);
  }

  // Everything in a message's box: its words. A deleted message, a call line
  // or a message that is only files has nothing to copy.
  function messageText(message) {
    if (!message || message.deletedAt || message.kind === 'call') return '';
    return selectionText(typeof message.body === 'string' ? message.body.trim() : '');
  }

  const api = { MAX_CHARS, selectionText, messageText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.acomsChatCopy = api;
})(typeof window !== 'undefined' ? window : this);
