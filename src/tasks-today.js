'use strict';

// The Today pane of the Tasks window: the morning "day check" list that
// ACOMS.Controller stores. Loaded after tasks-window.js and uses its helpers
// (el, $, act, showDialog, closeDialog) and its `state` / `ui`.
//
// Laid out like the day-check skill's own page: two queues (Yours, The
// company), four groups each, count tiles that filter, Type and From chips, a
// search. What is shown and in what order is decided in today-rules.js
// (tested); this file only draws it and wires the buttons.

const T = window.acomsTodayRules;

function todayData() {
  return state && state.today && state.today.enabled ? state.today.data : null;
}

// A fold the person opened or closed stays that way across redraws.
function fold(key, summaryNodes, bodyNodes, { cls = '', forced = false, defaultOpen = false } = {}) {
  const d = el('details', cls);
  const s = el('summary');
  s.append(...summaryNodes);
  d.append(s, ...bodyNodes);
  const stored = ui.today.open.has(key) ? true : ui.today.open.has(`!${key}`) ? false : defaultOpen;
  d.open = forced || stored;
  d.addEventListener('toggle', () => {
    if (forced) return;
    ui.today.open.delete(key);
    ui.today.open.delete(`!${key}`);
    ui.today.open.add(d.open ? key : `!${key}`);
  });
  return d;
}

function smallButton(label, cls, title, onClick) {
  const b = el('button', `btn btn--small ${cls || ''}`.trim(), label);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return b;
}

function todayAct(type, item, extra) {
  act({ type, id: item.id, ...(extra || {}) });
}

// ── The pane ───────────────────────────────────────────────────────────────

function renderToday() {
  const data = todayData();
  const badge = $('badge-today');
  if (!data) {
    badge.replaceChildren();
    return;
  }
  const counts = T.openCounts(data);
  if (counts.urgentImportant) {
    const s = el('span', 'count count--overdue', String(counts.urgentImportant));
    s.title = `${counts.urgentImportant} urgent and important`;
    badge.replaceChildren(s);
  } else {
    badge.replaceChildren();
  }
  if (ui.tab !== 'today') return;

  renderTodayHead(data);
  const view = T.buildView(data, ui.today);
  renderTodayFilters(view);
  renderTodayQueues(data, view);
  renderTodayFoot(data);
}

function renderTodayHead(data) {
  const h = T.header(data);
  $('today-title').textContent = h.title;
  $('today-read').textContent = h.read;
  $('today-read').hidden = !h.read;
  $('today-made').textContent = h.made;
  $('today-made').hidden = !h.made;
  const lines = [...h.lines];
  const st = state.today.status;
  if (st === 'signIn') lines.push('Your Controller sign-in has run out, so the list cannot be refreshed. Showing what was there last.');
  else if (st === 'error') lines.push('Could not refresh the list just now. Showing what was there last.');
  $('today-status').replaceChildren(...lines.map((l) => el('p', 'today__line', l)));

  const dealt = $('today-dealt');
  const n = (data.items || []).filter(T.isDealt).length;
  dealt.textContent = `Show what I have dealt with (${n})`;
  dealt.classList.toggle('chip--on', ui.today.showDealt);
  dealt.setAttribute('aria-pressed', ui.today.showDealt ? 'true' : 'false');
  dealt.hidden = n === 0 && !ui.today.showDealt;
  if ($('today-search').value !== ui.today.search) $('today-search').value = ui.today.search;
}

function chipButton(label, count, on, onClick) {
  const b = el('button', `chip${on ? ' chip--on' : ''}`, label);
  b.type = 'button';
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  if (count !== null && count !== undefined) b.append(el('b', 'today__chipn', String(count)));
  b.addEventListener('click', onClick);
  return b;
}

function renderTodayFilters(view) {
  const rows = [];
  if (view.types.length) {
    const row = el('div', 'today__chips');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'Show by type');
    row.append(el('span', 'today__chiplabel', 'Type'));
    row.append(
      chipButton('All', view.base, !ui.today.source, () => {
        ui.today.source = '';
        render();
      }),
      ...view.types.map((t) =>
        chipButton(t.label, t.count, ui.today.source === t.key, () => {
          ui.today.source = ui.today.source === t.key ? '' : t.key;
          render();
        })
      )
    );
    rows.push(row);
  }
  if (view.from.external + view.from.internal > 0) {
    const row = el('div', 'today__chips');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'Show by sender');
    row.append(el('span', 'today__chiplabel', 'From'));
    const pick = (o) => () => {
      ui.today.origin = ui.today.origin === o ? '' : o;
      render();
    };
    row.append(
      chipButton('All', null, !ui.today.origin, () => {
        ui.today.origin = '';
        render();
      }),
      chipButton('Outside ACOMS', view.from.external, ui.today.origin === 'external', pick('external')),
      chipButton('Inside ACOMS', view.from.internal, ui.today.origin === 'internal', pick('internal'))
    );
    rows.push(row);
  }
  $('today-filters').replaceChildren(...rows);
}

function renderTodayQueues(data, view) {
  $('today-queues').replaceChildren(...view.queues.map((q) => todayQueue(data, view, q)));
}

function todayQueue(data, view, q) {
  const sec = el('section', 'tqueue');
  const head = el('div', 'tqueue__head');
  // The queue's name, with the BAU switch beside it on the Yours side (Dion,
  // 2026-12-14: inline with the title, so it takes no row of its own).
  const titleRow = el('div', 'tqueue__title');
  titleRow.append(el('h3', 'tqueue__name', q.name));
  if (q.key === 'mine' && (q.bauCount > 0 || q.bauOn)) {
    const bau = el('button', `tbau${q.bauOn ? ' tbau--on' : ''}`);
    bau.type = 'button';
    bau.setAttribute('aria-pressed', q.bauOn ? 'true' : 'false');
    bau.title = q.bauOn ? 'Show everything again' : 'Show only my standing work';
    bau.append(el('span', 'tbau__name', 'BAU'), el('b', 'tbau__n', String(q.bauCount)));
    bau.addEventListener('click', () => {
      ui.today.bau = !ui.today.bau;
      render();
    });
    titleRow.append(bau);
  }
  head.append(titleRow, el('p', 'tqueue__sub', q.sub));

  const tiles = el('div', 'ttiles');
  for (const b of T.BANDS) {
    const on = q.show === b.key;
    const t = el('button', `ttile ttile--${b.key}${on ? ' ttile--on' : ''}`);
    t.type = 'button';
    t.setAttribute('aria-pressed', on ? 'true' : 'false');
    t.title = on ? 'Show all groups again' : `Show only ${b.name.toLowerCase()}`;
    t.append(el('b', 'ttile__n', String(q.tiles[b.key])), el('span', 'ttile__name', b.name));
    t.addEventListener('click', () => {
      ui.today.show[q.key] = on ? null : b.key;
      render();
    });
    tiles.append(t);
  }
  head.append(tiles);
  if (q.show) {
    const note = el('p', 'tqueue__showing', 'Showing one group. ');
    const all = el('button', 'linkbtn', 'Show all');
    all.type = 'button';
    all.addEventListener('click', () => {
      ui.today.show[q.key] = null;
      render();
    });
    note.append(all);
    head.append(note);
  }
  sec.append(head);

  if (q.bands.length === 0) {
    const what = view.filtering || q.show ? 'Nothing here matches.' : 'Nothing on the list.';
    sec.append(el('div', 'empty empty--small', what));
    return sec;
  }
  for (const b of q.bands) {
    const list = el('ul', 'trows');
    list.append(...b.items.map((i) => todayRow(i, data.day)));
    const title = [el('span', 'tband__name', b.name), el('span', 'tband__n', String(b.items.length)), el('em', 'tband__hint', b.hint)];
    if (b.key === 'b4') {
      // Everything else starts folded; a filter or the tile opens it.
      sec.append(
        fold(`band:${q.key}:b4`, title, [list], {
          cls: `tband tband--${b.key}`,
          forced: view.filtering || q.show === 'b4'
        })
      );
    } else {
      const box = el('div', `tband tband--${b.key}`);
      const h = el('div', 'tband__head');
      h.append(...title);
      box.append(h, list);
      sec.append(box);
    }
  }
  return sec;
}

function todayRow(item, day) {
  const mode = T.rowMode(item);
  const row = el('li', `trow${mode === 'dealt' ? ' trow--dealt' : ''}${item._pending ? ' trow--saving' : ''}`);

  const m = T.dueMarker(item.due, day);
  const due = el('div', `tdue tdue--${m.tone}`);
  due.append(el('span', 'tdue__top', m.top));
  if (m.sub) due.append(el('small', 'tdue__sub', m.sub));
  row.append(due);

  const body = el('div', 'trow__body');
  body.append(el('div', 'trow__title', item.title || '(no title)'));
  if (item.need) body.append(el('div', 'trow__need', item.need));

  const meta = el('div', 'trow__meta');
  const src = T.sourceLabel(item.source);
  if (src) meta.append(el('span', 'ttag', src));
  if (item.origin) meta.append(el('span', `ttag ${item.origin === 'external' ? 'ttag--out' : 'ttag--in'}`, item.origin === 'external' ? 'Outside' : 'Inside'));
  const bits = [];
  if (item.who) bits.push(el('span', null, `From ${item.who}`));
  if (item.last) bits.push(el('span', null, `last word ${item.last}`));
  if (item.owner) bits.push(el('b', 'trow__owner', item.owner));
  if (item.money) bits.push(el('b', 'trow__money', item.money));
  if (item.job) bits.push(el('span', null, item.job));
  if (item.waiting === 'client' && item.daysWaiting !== null) {
    bits.push(el('span', 'trow__waiting', item.daysWaiting === 0 ? 'asked today' : `waiting ${item.daysWaiting} day${item.daysWaiting === 1 ? '' : 's'}`));
  }
  if (item.daysOnList > 0) bits.push(el('span', null, `on the list ${item.daysOnList} day${item.daysOnList === 1 ? '' : 's'}`));
  for (const b of bits) meta.append(el('i', 'trow__dot'), b);
  body.append(meta);

  if (item.find) body.append(findRow(item));

  if (item.evidence && item.evidence.length) {
    const ul = el('ul', 'trow__evlist');
    ul.append(...item.evidence.map((e) => el('li', null, e)));
    body.append(fold(`ev:${item.id}`, [document.createTextNode('Evidence')], [ul], { cls: 'trow__ev' }));
  }

  // The actions are always on screen, never only on hover.
  const actions = el('div', 'trow__actions');
  const busy = Boolean(item._pending);
  if (mode === 'open') {
    actions.append(
      smallButton('Done', 'btn--ok', 'Dealt with', () => todayAct('today:done', item)),
      smallButton('Add to my tasks', '', 'Make it a Quick Task of yours', () => todayAct('today:task-mine', item)),
      smallButton('Give to a person', '', 'Make it a Quick Task for someone else', () => openPersonPicker(item)),
      smallButton('ACOMS task', '', 'Put it on the company queue', () => openStreamPicker(item)),
      smallButton('Not ours', 'btn--amber', 'Nothing for ACOMS to do', () => todayAct('today:ignore', item))
    );
  } else {
    actions.append(el('span', `trow__state${mode === 'task' ? ' trow__state--task' : ''}`, T.dealtLabel(item)));
    actions.append(smallButton('Reopen', '', 'Put it back on the list', () => todayAct('today:reopen', item)));
  }
  if (busy) for (const b of actions.querySelectorAll('button')) b.disabled = true;
  body.append(actions);
  row.append(body);
  return row;
}

// ── The email line: find the real email in Outlook ─────────────────────────
// Rows are retitled, so each one with an email says the email's own subject,
// sender, day and mailbox, with Copy subject and (when the copy is in the
// person's own mailbox) Open in Outlook. Always on screen, never on hover.

// The row whose subject was just copied, so a redraw in the next 1.5 s still
// says "Copied".
let todayCopied = { id: null, until: 0 };
let todayCopiedTimer = null;

function findRow(item) {
  const f = item.find;
  const line = el('div', 'trow__find');
  const text = el('span', 'trow__findtext');
  for (const p of T.findParts(f)) text.append(p.subject ? el('span', 'trow__subject', p.text) : document.createTextNode(p.text));
  line.append(text);

  const copied = todayCopied.id === item.id && Date.now() < todayCopied.until;
  const copy = smallButton(copied ? 'Copied' : 'Copy subject', '', 'Copy the email subject, to paste into Outlook search', async () => {
    const ok = await window.acomsTasks.copyText(f.subject);
    if (!ok) return;
    todayCopied = { id: item.id, until: Date.now() + 1500 };
    copy.textContent = 'Copied';
    clearTimeout(todayCopiedTimer);
    todayCopiedTimer = setTimeout(() => {
      todayCopied = { id: null, until: 0 };
      render();
    }, 1500);
  });
  const tools = el('span', 'trow__findtools');
  tools.append(copy);
  if (f.link) {
    // Only the row's id goes to the main process; it finds and checks the link.
    tools.append(smallButton('Open in Outlook', '', 'Open this email in Outlook on the web', () => window.acomsTasks.openEmail(item.id)));
  } else {
    tools.append(el('span', 'trow__findhint', 'Search this subject in Outlook'));
  }
  line.append(tools);
  return line;
}

function renderTodayFoot(data) {
  const parts = [];
  const list = (items) => {
    const ul = el('ul', 'tfoot__list');
    ul.append(...items);
    return ul;
  };
  if (data.handled.length) {
    const items = data.handled.map((h) => {
      const li = el('li');
      li.append(el('b', null, h.title));
      if (h.note) li.append(document.createTextNode(` ${h.note}`));
      return li;
    });
    parts.push(fold('foot:handled', [document.createTextNode(`Already handled (${data.handled.length})`)], [list(items)], { cls: 'tfoot__box' }));
  }
  if (data.noise.length) {
    const total = data.noise.reduce((n, x) => n + (x.count || 0), 0);
    const items = data.noise.map((h) => {
      const li = el('li');
      li.append(el('b', null, `${h.count} ${h.label}`));
      if (h.note) li.append(document.createTextNode(` ${h.note}`));
      return li;
    });
    parts.push(fold('foot:noise', [document.createTextNode(`Noise, read once (${total})`)], [list(items)], { cls: 'tfoot__box' }));
  }
  for (const [title, lines] of [
    ['Checked', data.checked],
    ['Not checked', data.notChecked]
  ]) {
    if (!lines.length) continue;
    const box = el('section', 'tfoot__box');
    box.append(el('h4', 'tfoot__title', title), list(lines.map((l) => el('li', null, l))));
    parts.push(box);
  }
  $('today-foot').replaceChildren(...parts);
}

// ── Give to a person ───────────────────────────────────────────────────────
// A small picker over the people the Tasks window already knows (the
// assignees list): type to narrow, Up / Down and Enter to choose.

function openPersonPicker(item) {
  ui.dialog = { kind: 'confirm' };
  const box = el('div', 'dialog__box dialog__box--small');
  box.append(el('h2', null, 'Give to a person'), el('p', 'pane__note', item.title));
  const inputEl = el('input', 'tpick__input');
  inputEl.type = 'text';
  inputEl.autocomplete = 'off';
  inputEl.placeholder = 'Type a name';
  inputEl.setAttribute('aria-label', 'Person');
  const list = el('div', 'tpick__list');
  list.setAttribute('role', 'listbox');
  let found = [];
  let on = 0;

  const choose = (p) => {
    if (!p) return;
    closeDialog();
    todayAct('today:task-person', item, { assigneeId: p.id });
  };
  const draw = () => {
    found = T.filterPeople(state.assignees || [], inputEl.value);
    if (on >= found.length) on = Math.max(0, found.length - 1);
    if (!found.length) {
      list.replaceChildren(el('div', 'suggest__none', (state.assignees || []).length ? 'Nobody by that name' : 'The staff list has not loaded yet'));
      return;
    }
    list.replaceChildren(
      ...found.map((p, i) => {
        const b = el('button', `suggest__item${i === on ? ' suggest__item--on' : ''}`, T.personName(p));
        b.type = 'button';
        b.setAttribute('role', 'option');
        b.setAttribute('aria-selected', i === on ? 'true' : 'false');
        b.addEventListener('mousedown', (e) => {
          e.preventDefault();
          choose(p);
        });
        return b;
      })
    );
  };
  inputEl.addEventListener('input', () => {
    on = 0;
    draw();
  });
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (found.length) on = (on + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length;
      draw();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(found[on]);
    }
  });

  const actions = el('div', 'dialog__actions');
  const cancel = el('button', 'btn', 'Cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', closeDialog);
  actions.append(cancel);
  box.append(inputEl, list, actions);
  showDialog(box);
  draw();
  inputEl.focus();
}

// ── ACOMS task: Critical or Routine ────────────────────────────────────────

function openStreamPicker(item) {
  ui.dialog = { kind: 'confirm' };
  const box = el('div', 'dialog__box dialog__box--small');
  box.append(
    el('h2', null, 'Make it an ACOMS task'),
    el('p', 'pane__note', item.title),
    el('p', null, 'Critical goes on the ACOMS Tasks list now. Routine goes on its Routine card.')
  );
  const actions = el('div', 'dialog__actions');
  const pick = (stream) => () => {
    closeDialog();
    todayAct('today:task-company', item, { stream });
  };
  const critical = el('button', 'btn btn--primary', 'Critical');
  critical.type = 'button';
  critical.addEventListener('click', pick('CRITICAL'));
  const routine = el('button', 'btn', 'Routine');
  routine.type = 'button';
  routine.addEventListener('click', pick('ROUTINE'));
  const cancel = el('button', 'btn', 'Cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', closeDialog);
  actions.append(critical, routine, cancel);
  box.append(actions);
  showDialog(box);
  critical.focus();
}

// ── Wiring ─────────────────────────────────────────────────────────────────

$('today-search').addEventListener('input', (e) => {
  ui.today.search = e.target.value;
  render();
});
$('today-search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.today.search) {
    e.stopPropagation();
    ui.today.search = '';
    e.target.value = '';
    render();
  }
});
$('today-dealt').addEventListener('click', () => {
  ui.today.showDealt = !ui.today.showDealt;
  render();
});
document.addEventListener('keydown', (e) => {
  if (!state || ui.tab !== 'today' || ui.dialog || e.defaultPrevented) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    $('today-search').focus();
    $('today-search').select();
  }
});

// A state that arrived before this file loaded is waiting to be drawn.
render();
