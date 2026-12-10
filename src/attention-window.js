'use strict';

// Renderer for one attention alert (each has its own window). Draws what it is
// given; the name goes on the page with textContent, so it can never become
// markup.

const alertEl = document.getElementById('alert');
const nameEl = document.getElementById('name');
const timeEl = document.getElementById('time');
let key = null;

window.acomsAttentionAlert.onShow((message) => {
  key = message.key;
  nameEl.textContent = message.name;
  nameEl.className = `who__name${message.size === 'm' ? ' who__name--m' : message.size === 's' ? ' who__name--s' : ''}`;
  timeEl.textContent = message.time || '';
  alertEl.classList.toggle('alert--in', Boolean(message.animate));
  alertEl.hidden = false;
});

document.getElementById('open').addEventListener('click', () => {
  if (key) window.acomsAttentionAlert.open(key);
});
document.getElementById('dismiss').addEventListener('click', () => {
  if (key) window.acomsAttentionAlert.dismiss(key);
});
