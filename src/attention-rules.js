'use strict';

// ---------------------------------------------------------------------------
// Attention rules
// ---------------------------------------------------------------------------
// Dion, 2026-12-10: "an old school get someones attention button. an ! that
// you click and it chucks up a big actual notification that looks like a !
// with the persons name whos trying to get your attention".
//
// It travels as an ordinary chat message of kind "attention" (ACOMS.Controller
// fixes its words and allows one per person per conversation every 30
// seconds), so it syncs, counts as unread and leaves a line in the thread. A
// Launcher too old to know the kind shows the words as a normal message.
//
// Pure, so it can be unit-tested; loaded by chat.html as a plain script
// (window.acomsAttention) and by the main process through require.

(function (root) {
  const KIND = 'attention';
  const BODY = 'Wants your attention';
  // The same wait the server enforces; the button sits out this long.
  const COOLDOWN_MS = 30 * 1000;

  // The alert's window (transparent): the mark, its glow and the name beside
  // it, with room for the shake (they move inside the window, which stays put).
  const ALERT_WIDTH = 760;
  const ALERT_HEIGHT = 440;
  // A second alert (someone else, while the first is still up) sits a little
  // down and right of the one before, so both can be seen and clicked.
  const STACK_STEP = 36;
  const MAX_ALERTS = 4;

  function isAttention(m) {
    return Boolean(m && m.kind === KIND && !m.deletedAt);
  }

  // The attention messages in a batch that should throw an alert: someone
  // else's, one per sender (their newest), unless I am looking at that very
  // conversation right now.
  function alertsFor({ fresh = [], meId = null, watchingConversationId = null } = {}) {
    const bySender = new Map();
    for (const m of fresh) {
      if (!isAttention(m) || !m.senderId || m.senderId === meId) continue;
      if (watchingConversationId && m.conversationId === watchingConversationId) continue;
      bySender.set(m.senderId, m);
    }
    return [...bySender.values()];
  }

  // The quiet line the thread keeps.
  function lineText(m, meId, otherName) {
    if (m && meId && m.senderId === meId) {
      return otherName ? `You asked for ${possessive(otherName)} attention` : 'You asked for their attention';
    }
    return `${(m && m.senderName) || 'Someone'} wants your attention`;
  }

  function possessive(name) {
    const n = String(name).trim();
    return /s$/i.test(n) ? `${n}'` : `${n}'s`;
  }

  // Milliseconds until the button may be used again (0 = now).
  function waitMs(lastSentMs, nowMs) {
    if (!lastSentMs) return 0;
    return Math.max(0, COOLDOWN_MS - (nowMs - lastSentMs));
  }

  // The name is the biggest thing on the alert. A short name goes up whole
  // ("JD", "Dion H"); a longer one goes up as the first name alone, with the
  // full name in the small line under it.
  function bigName(name) {
    const full = String(name || '').trim().replace(/\s+/g, ' ');
    if (full.length <= 8) return full || 'Someone';
    return full.split(' ')[0];
  }

  // The size the big name is set in, so it stays on one line.
  function nameSize(big) {
    const len = String(big || '').length;
    if (len <= 6) return 'l';
    if (len <= 9) return 'm';
    return 's';
  }

  // Where the alert's window goes: the middle of the screen's work area, each
  // further one stepped down and right.
  function alertBounds(workArea, slot = 0) {
    const width = ALERT_WIDTH;
    const height = ALERT_HEIGHT;
    const step = Math.max(0, Math.min(slot, MAX_ALERTS - 1)) * STACK_STEP;
    const x = workArea.x + (workArea.width - width) / 2 + step;
    const y = workArea.y + (workArea.height - height) / 2 + step;
    return {
      width,
      height,
      // Never off the screen it is on, even a small one.
      x: Math.round(Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - width))),
      y: Math.round(Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - height)))
    };
  }

  // The way in: the window comes up from the bottom edge of the screen to its
  // place, overshooting a little and settling. `t` runs 0 to 1.
  const RISE_MS = 620;
  function riseBounds(workArea, end, t) {
    const p = Math.max(0, Math.min(1, t));
    // Ease out with a small overshoot ("back").
    const c = 1.7;
    const eased = 1 + (c + 1) * Math.pow(p - 1, 3) + c * Math.pow(p - 1, 2);
    const startY = workArea.y + workArea.height;
    return { ...end, y: Math.round(startY + (end.y - startY) * eased) };
  }

  const api = {
    RISE_MS,
    riseBounds,
    KIND,
    BODY,
    COOLDOWN_MS,
    ALERT_WIDTH,
    ALERT_HEIGHT,
    MAX_ALERTS,
    isAttention,
    alertsFor,
    lineText,
    waitMs,
    bigName,
    nameSize,
    alertBounds
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.acomsAttention = api;
})(typeof window !== 'undefined' ? window : this);
