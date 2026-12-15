'use strict';

const test = require('node:test');
const assert = require('node:assert');
const T = require('../src/today-rules');

const DAY = '2026-12-14'; // a Monday

const item = (over) => ({
  id: over.id || 'i',
  key: '',
  queue: 'mine',
  urgent: false,
  important: false,
  due: null,
  title: 'x',
  need: '',
  source: 'email',
  origin: null,
  who: '',
  last: '',
  owner: '',
  money: '',
  job: '',
  evidence: [],
  daysOnList: 0,
  state: 'open',
  taskId: null,
  ...over
});

const list = (items, over = {}) =>
  T.parseDayCheck({
    enabled: true,
    day: DAY,
    listDay: DAY,
    run: { status: 'DONE', machine: 'PC', startedAt: null, finishedAt: null, error: null },
    shouldRun: false,
    read: 'Read 3 mailboxes.',
    readAt: null,
    items,
    handled: [],
    noise: [],
    checked: [],
    notChecked: [],
    ...over
  });

test('a due date of today or earlier makes a row urgent, whatever the list says', () => {
  assert.strictEqual(T.isUrgent(item({ due: '2026-12-14' }), DAY), true);
  assert.strictEqual(T.isUrgent(item({ due: '2026-12-01' }), DAY), true);
  assert.strictEqual(T.isUrgent(item({ due: '2026-12-15' }), DAY), false);
  assert.strictEqual(T.isUrgent(item({ urgent: true }), DAY), true);
  assert.strictEqual(T.isUrgent(item({}), DAY), false);
});

test('the four groups: urgent and important, urgent, important, everything else', () => {
  assert.strictEqual(T.bandOf(item({ urgent: true, important: true }), DAY), 'b1');
  assert.strictEqual(T.bandOf(item({ due: '2026-12-10', important: true }), DAY), 'b1');
  assert.strictEqual(T.bandOf(item({ urgent: true }), DAY), 'b2');
  assert.strictEqual(T.bandOf(item({ important: true }), DAY), 'b3');
  assert.strictEqual(T.bandOf(item({}), DAY), 'b4');
  assert.deepStrictEqual(
    T.BANDS.map((b) => b.name),
    ['Clients waiting', 'Urgent and important', 'Urgent', 'Important', 'Everything else']
  );
});

test('due markers: overdue solid, today outlined, the week amber, later plain, no date grey', () => {
  assert.deepStrictEqual(T.dueMarker('2026-12-11', DAY), { tone: 'late', top: 'Overdue', sub: '3 days' });
  assert.deepStrictEqual(T.dueMarker('2026-12-13', DAY), { tone: 'late', top: 'Overdue', sub: '1 day' });
  assert.deepStrictEqual(T.dueMarker('2026-12-14', DAY), { tone: 'today', top: 'Today', sub: '' });
  assert.deepStrictEqual(T.dueMarker('2026-12-15', DAY), { tone: 'soon', top: 'Tomorrow', sub: 'Tue 15 Dec' });
  assert.deepStrictEqual(T.dueMarker('2026-12-18', DAY), { tone: 'soon', top: 'Fri', sub: '18 Dec' });
  assert.deepStrictEqual(T.dueMarker('2026-12-30', DAY), { tone: 'far', top: '30 Dec', sub: '16 days' });
  assert.deepStrictEqual(T.dueMarker(null, DAY), { tone: 'none', top: 'No date', sub: '' });
  assert.deepStrictEqual(T.dueMarker('soon', DAY), { tone: 'none', top: 'No date', sub: '' });
});

test('niceDay reads a calendar day the same in any time zone', () => {
  assert.strictEqual(T.niceDay('2026-12-14'), 'Mon 14 Dec');
  assert.strictEqual(T.niceDay('2027-01-01'), 'Fri 1 Jan');
  assert.strictEqual(T.niceDay('nope'), '');
});

test('parseDayCheck: anything but enabled:true is no list', () => {
  assert.deepStrictEqual(T.parseDayCheck(null), { enabled: false });
  assert.deepStrictEqual(T.parseDayCheck({ enabled: false, items: [{ id: 1 }] }), { enabled: false });
  assert.deepStrictEqual(T.parseDayCheck({ enabled: 'yes' }), { enabled: false });
  assert.deepStrictEqual(T.parseDayCheck('<html>'), { enabled: false });
});

test('parseDayCheck tidies rows and drops ones without an id', () => {
  const d = T.parseDayCheck({
    enabled: true,
    day: DAY,
    listDay: DAY,
    items: [
      { id: 7, queue: 'company', due: 'tomorrow', state: 'weird', evidence: ['a', null, 'b'], daysOnList: '3' },
      { title: 'no id' }
    ],
    noise: [{ label: 'circulars', count: '4' }]
  });
  assert.strictEqual(d.enabled, true);
  assert.strictEqual(d.items.length, 1);
  const [i] = d.items;
  assert.strictEqual(i.id, '7');
  assert.strictEqual(i.queue, 'company');
  assert.strictEqual(i.due, null);
  assert.strictEqual(i.state, 'open');
  assert.deepStrictEqual(i.evidence, ['a', 'b']);
  assert.strictEqual(i.daysOnList, 3);
  assert.deepStrictEqual(d.handled, []);
  assert.strictEqual(d.noise[0].count, 4);
  assert.strictEqual(d.run, null);
});

test('buildView groups each queue, hides empty groups, and sorts by due date', () => {
  const d = list([
    item({ id: 'a', urgent: true, important: true, due: '2026-12-14' }),
    item({ id: 'b', urgent: true, important: true, due: '2026-12-12' }),
    item({ id: 'c', important: true }),
    item({ id: 'd', queue: 'company' })
  ]);
  const v = T.buildView(d, {});
  const [mine, company] = v.queues;
  assert.strictEqual(mine.key, 'mine');
  assert.deepStrictEqual(mine.bands.map((b) => b.key), ['b1', 'b3']);
  assert.deepStrictEqual(mine.bands[0].items.map((i) => i.id), ['b', 'a']);
  assert.deepStrictEqual(mine.tiles, { b0: 0, b1: 2, b2: 0, b3: 1, b4: 0 });
  assert.deepStrictEqual(company.bands.map((b) => b.key), ['b4']);
});

test('no date sorts last; then the longest on the list', () => {
  const d = list([
    item({ id: 'n', important: true }),
    item({ id: 'old', important: true, daysOnList: 5 }),
    item({ id: 'dated', important: true, due: '2026-12-20' })
  ]);
  const ids = T.buildView(d, {}).queues[0].bands[0].items.map((i) => i.id);
  assert.deepStrictEqual(ids, ['dated', 'old', 'n']);
});

test('a tile shows only its group; tile counts follow the type, from and search filters', () => {
  const d = list([
    item({ id: 'e1', urgent: true, important: true, source: 'email', origin: 'external', title: 'Bob at council' }),
    item({ id: 'e2', urgent: true, source: 'email', origin: 'internal' }),
    item({ id: 't1', urgent: true, source: 'task' }),
    item({ id: 'm1', source: 'money', title: 'Invoice A1209' })
  ]);
  const one = T.buildView(d, { show: { mine: 'b2' } }).queues[0];
  assert.deepStrictEqual(one.bands.map((b) => b.key), ['b2']);
  assert.strictEqual(one.show, 'b2');

  const emails = T.buildView(d, { source: 'email' }).queues[0];
  assert.deepStrictEqual(emails.tiles, { b0: 0, b1: 1, b2: 1, b3: 0, b4: 0 });

  const outside = T.buildView(d, { source: 'email', origin: 'external' }).queues[0];
  assert.deepStrictEqual(outside.tiles, { b0: 0, b1: 1, b2: 0, b3: 0, b4: 0 });

  const found = T.buildView(d, { search: 'a1209' });
  assert.strictEqual(found.shown, 1);
  assert.strictEqual(found.filtering, true);
  assert.deepStrictEqual(found.queues[0].bands.map((b) => b.key), ['b4']);
});

test('type chips list only the kinds present, with counts; from counts by origin', () => {
  const d = list([
    item({ id: '1', source: 'email', origin: 'external' }),
    item({ id: '2', source: 'email', origin: 'internal' }),
    item({ id: '3', source: 'calendar' })
  ]);
  const v = T.buildView(d, {});
  assert.deepStrictEqual(v.types, [
    { key: 'email', label: 'Email', count: 2 },
    { key: 'calendar', label: 'Calendar', count: 1 }
  ]);
  assert.deepStrictEqual(v.from, { external: 1, internal: 1 });
});

test('dealt-with rows hide unless asked for; a row made into a task stays', () => {
  const d = list([
    item({ id: 'open' }),
    item({ id: 'done', state: 'done' }),
    item({ id: 'ign', state: 'ignored' }),
    item({ id: 'closed', state: 'task-closed' }),
    item({ id: 'task', state: 'task' })
  ]);
  const hidden = T.buildView(d, {});
  assert.strictEqual(hidden.dealtCount, 3);
  assert.deepStrictEqual(hidden.queues[0].bands[0].items.map((i) => i.id).sort(), ['open', 'task']);
  const shown = T.buildView(d, { showDealt: true });
  assert.strictEqual(shown.queues[0].bands[0].items.length, 5);
  assert.strictEqual(T.rowMode(d.items[0]), 'open');
  assert.strictEqual(T.rowMode(d.items[1]), 'dealt');
  assert.strictEqual(T.rowMode(d.items[4]), 'task');
  assert.strictEqual(T.dealtLabel(d.items[2]), 'Not ours');
});

test('buildView of no list is empty, not an error', () => {
  const v = T.buildView({ enabled: false }, {});
  assert.strictEqual(v.all, 0);
  assert.deepStrictEqual(v.queues.map((q) => q.bands.length), [0, 0]);
});

test('header: an old list and a running or failed run say so plainly', () => {
  const fresh = T.header(list([]));
  assert.strictEqual(fresh.title, 'Today, Mon 14 Dec');
  assert.strictEqual(fresh.read, 'Read 3 mailboxes.');
  assert.deepStrictEqual(fresh.lines, []);

  const old = T.header(list([], { listDay: '2026-12-12', run: { status: 'RUNNING', machine: 'DionWorkPC' } }));
  assert.deepStrictEqual(old.lines, [
    "This is the list from Sat 12 Dec. Today's has not run yet.",
    "Today's list is being made on DionWorkPC."
  ]);

  const failed = T.header(list([], { listDay: '2026-12-12', run: { status: 'FAILED', error: 'mail sync timed out' } }));
  assert.ok(failed.lines.includes("Today's run failed: mail sync timed out. It will be tried again."));
});

test('openCounts counts open rows only, with due-today rows as urgent', () => {
  const d = list([
    item({ id: '1', important: true, due: DAY }),
    item({ id: '2', queue: 'company', urgent: true, important: true }),
    item({ id: '3', queue: 'company' }),
    item({ id: '4', urgent: true, important: true, state: 'done' }),
    item({ id: '5', state: 'task' })
  ]);
  assert.deepStrictEqual(T.openCounts(d), { mine: 1, company: 2, urgentImportant: 2 });
});

test('ready card: once a day, when today\'s run is DONE', () => {
  const d = list([item({ id: '1', urgent: true, important: true }), item({ id: '2', queue: 'company' })]);
  const first = T.readyDecision({ data: d, lastAnnounced: '2026-12-13' });
  assert.strictEqual(first.show, true);
  assert.strictEqual(first.record, DAY);
  assert.deepStrictEqual(first.card, {
    label: 'Day check',
    title: "Today's list is ready",
    body: '1 yours, 1 for the company. 1 urgent and important.'
  });
  const again = T.readyDecision({ data: d, lastAnnounced: DAY });
  assert.deepStrictEqual(again, { show: false, record: null, card: null });
});

test('ready card: not while the run is running or failed, nor for an older list', () => {
  for (const status of ['RUNNING', 'FAILED']) {
    const d = list([], { run: { status } });
    assert.strictEqual(T.readyDecision({ data: d, lastAnnounced: '2026-12-13' }).show, false);
  }
  const old = list([], { listDay: '2026-12-13' });
  assert.strictEqual(T.readyDecision({ data: old, lastAnnounced: '2026-12-12' }).show, false);
  assert.strictEqual(T.readyDecision({ data: { enabled: false } }).show, false);
});

test('ready card: silent on the first poll after install when the list is from an earlier day', () => {
  const old = list([], { listDay: '2026-12-12' });
  const d = T.readyDecision({ data: old, lastAnnounced: null });
  assert.strictEqual(d.show, false);
  assert.strictEqual(d.record, '2026-12-12', 'that older list is remembered as seen');
  // ...and today's list, when it lands, is announced.
  const today = list([]);
  assert.strictEqual(T.readyDecision({ data: today, lastAnnounced: d.record }).show, true);
  // A first poll that finds today's list ready does announce it.
  assert.strictEqual(T.readyDecision({ data: today, lastAnnounced: null }).show, true);
});

test('ready card: muted or quiet hours postpone it, they do not drop it', () => {
  const d = list([]);
  const quiet = T.readyDecision({ data: d, lastAnnounced: '2026-12-13', quiet: true });
  assert.deepStrictEqual(quiet, { show: false, record: null, card: null }, 'nothing recorded, so it is asked again');
  assert.strictEqual(T.readyDecision({ data: d, lastAnnounced: '2026-12-13', quiet: false }).show, true);
});

test('actionBody: the route\'s actions, and nothing else', () => {
  assert.deepStrictEqual(T.actionBody({ type: 'today:done', id: '1' }), { action: 'done' });
  assert.deepStrictEqual(T.actionBody({ type: 'today:ignore', id: '1' }), { action: 'ignore' });
  assert.deepStrictEqual(T.actionBody({ type: 'today:reopen', id: '1' }), { action: 'reopen' });
  assert.deepStrictEqual(T.actionBody({ type: 'today:task-mine', id: '1' }), { action: 'task-mine' });
  assert.deepStrictEqual(T.actionBody({ type: 'today:task-person', id: '1', assigneeId: 'e9' }), {
    action: 'task-person',
    assigneeId: 'e9'
  });
  assert.strictEqual(T.actionBody({ type: 'today:task-person', id: '1' }), null);
  assert.deepStrictEqual(T.actionBody({ type: 'today:task-company', id: '1', stream: 'ROUTINE' }), {
    action: 'task-company',
    stream: 'ROUTINE'
  });
  assert.strictEqual(T.actionBody({ type: 'today:task-company', id: '1', stream: 'LOW' }), null);
  assert.strictEqual(T.actionBody({ type: 'today:delete', id: '1' }), null);
  assert.strictEqual(T.actionBody({ type: 'today:done' }), null);
});

test('applyOptimistic shows the new state at once, on that row only', () => {
  const d = list([item({ id: '1' }), item({ id: '2' })]);
  const after = T.applyOptimistic(d, { type: 'today:ignore', id: '1' });
  assert.strictEqual(after.items[0].state, 'ignored');
  assert.strictEqual(after.items[0]._pending, true);
  assert.strictEqual(after.items[1].state, 'open');
  assert.strictEqual(d.items[0].state, 'open', 'the original is untouched');
  assert.strictEqual(T.applyOptimistic(d, { type: 'today:task-company', id: '2' }).items[1].state, 'task');
  assert.strictEqual(T.applyOptimistic(d, { type: 'today:reopen', id: '2' }).items[1].state, 'open');
});

test('poll every 15 s with the window open, 60 s otherwise, slowly with no list', () => {
  assert.strictEqual(T.pollIntervalMs({ windowOpen: true }), 15000);
  assert.strictEqual(T.pollIntervalMs({ windowOpen: false }), 60000);
  assert.strictEqual(T.pollIntervalMs({ windowOpen: true, status: 'unavailable' }), 300000);
  assert.strictEqual(T.pollIntervalMs({ status: 'disabled' }), 300000);
});

test('the person picker narrows by every word typed, names starting with it first', () => {
  const people = [
    { id: '1', firstName: 'James', lastName: 'Denison' },
    { id: '2', firstName: 'Hayley', lastName: 'Gosper' },
    { id: '3', firstName: 'Helen', lastName: 'Gosper' },
    { id: '4', firstName: 'Dion', lastName: 'H' },
    { id: '', firstName: 'No', lastName: 'Id' }
  ];
  assert.deepStrictEqual(T.filterPeople(people, 'gos').map((p) => p.id), ['2', '3']);
  assert.deepStrictEqual(T.filterPeople(people, 'he gos').map((p) => p.id), ['3']);
  assert.deepStrictEqual(T.filterPeople(people, 'd').map((p) => p.id)[0], '4');
  assert.strictEqual(T.filterPeople(people, '').length, 4);
  assert.deepStrictEqual(T.filterPeople(people, 'zzz'), []);
});

test('inside a group, a row from outside ACOMS comes before one between colleagues', () => {
  const rows = [
    { title: 'colleague, due sooner', origin: 'internal', due: '2026-12-10' },
    { title: 'client, due later', origin: 'external', due: '2026-12-16' },
    { title: 'task, no origin', origin: null, due: '2026-12-01' }
  ];
  const sorted = [...rows].sort(T.compareItems).map((r) => r.title);
  assert.deepStrictEqual(sorted, ['client, due later', 'task, no origin', 'colleague, due sooner']);
});

test('the BAU switch narrows the Yours side to standing work and leaves the company side alone', () => {
  const data = T.parseDayCheck({
    enabled: true,
    day: '2026-12-14',
    items: [
      { id: '1', queue: 'mine', title: 'Admin timesheets', bau: true, urgent: true, important: true },
      { id: '2', queue: 'mine', title: 'Quote for a client', urgent: true, important: true },
      { id: '3', queue: 'company', title: 'Vac truck', urgent: true, important: true }
    ]
  });
  const off = T.buildView(data, {});
  assert.strictEqual(off.queues[0].total, 2);
  assert.strictEqual(off.queues[0].bauCount, 1);
  const on = T.buildView(data, { bau: true });
  assert.strictEqual(on.queues[0].total, 1);
  assert.strictEqual(on.queues[0].bands[0].items[0].title, 'Admin timesheets');
  assert.strictEqual(on.queues[1].total, 1);
});

test('a client waiting goes in its own first group, longest wait first, whatever its marks', () => {
  const data = T.parseDayCheck({
    enabled: true,
    day: '2026-12-14',
    items: [
      { id: '1', queue: 'mine', title: 'asked last week', waiting: 'client', waitingSince: '2026-12-07', daysWaiting: 7 },
      { id: '2', queue: 'mine', title: 'asked a month ago', waiting: 'client', waitingSince: '2026-11-14', daysWaiting: 30, urgent: true, important: true },
      { id: '3', queue: 'mine', title: 'internal and urgent', waiting: 'colleague', urgent: true, important: true },
      { id: '4', queue: 'mine', title: 'client, no date', waiting: 'client' }
    ]
  });
  const view = T.buildView(data, {});
  const q = view.queues[0];
  assert.strictEqual(q.bands[0].key, 'b0');
  assert.deepStrictEqual(q.bands[0].items.map((i) => i.title), ['asked a month ago', 'asked last week', 'client, no date']);
  assert.strictEqual(q.tiles.b0, 3);
  assert.strictEqual(q.tiles.b1, 1);
});

// ── Finding the email in Outlook ────────────────────────────────────────────

const LINK = 'https://outlook.office365.com/owa/?ItemID=AAMk123&exvsurl=1&viewmodel=ReadMessageItem';

test('find is carried through: the real subject, sender, day, mailbox and an Outlook link', () => {
  const d = list([
    {
      id: 'e1',
      title: 'Retitled row',
      find: { subject: '  RE: A1209 Halifax PO 4500123  ', from: 'bob@client.com.au', date: '2026-12-14', mailbox: 'dion', link: LINK }
    }
  ]);
  assert.deepStrictEqual(d.items[0].find, {
    subject: '  RE: A1209 Halifax PO 4500123  ',
    from: 'bob@client.com.au',
    date: '2026-12-14',
    mailbox: 'dion',
    link: LINK
  });
  const office = list([{ id: 'e2', find: { subject: 'S', link: 'https://outlook.office.com/mail/id/x' } }]);
  assert.strictEqual(office.items[0].find.link, 'https://outlook.office.com/mail/id/x');
});

test('find: missing, or with no subject, is null; nulls stay null; a non-Outlook link is dropped', () => {
  const d = list([
    { id: 'a' },
    { id: 'b', find: null },
    { id: 'c', find: { subject: '', from: 'x@y.z' } },
    { id: 'd', find: { from: 'x@y.z' } },
    { id: 'e', find: 'RE: something' },
    { id: 'f', find: { subject: 'S', from: null, date: null, mailbox: null, link: null } },
    { id: 'g', find: { subject: 'S', date: '14/12/2026', link: 'https://evil.example.com/outlook.office365.com/' } },
    { id: 'h', find: { subject: 'S', link: 'https://outlook.office365.com.evil.com/x' } },
    { id: 'i', find: { subject: 'S', link: 'javascript:alert(1)' } },
    { id: 'j', find: { subject: 'S', link: 'http://outlook.office365.com/owa/' } }
  ]);
  const byId = Object.fromEntries(d.items.map((i) => [i.id, i.find]));
  assert.strictEqual(byId.a, null);
  assert.strictEqual(byId.b, null);
  assert.strictEqual(byId.c, null);
  assert.strictEqual(byId.d, null);
  assert.strictEqual(byId.e, null);
  assert.deepStrictEqual(byId.f, { subject: 'S', from: null, date: null, mailbox: null, link: null });
  assert.strictEqual(byId.g.date, null);
  for (const k of ['g', 'h', 'i', 'j']) assert.strictEqual(byId[k].link, null, k);
});

test('the email line: full, partial, and the requests inbox', () => {
  assert.strictEqual(
    T.findLine({ subject: 'RE: PO 4500123', from: 'bob@client.com.au', date: '2026-12-14', mailbox: 'dion', link: null }),
    'Email: "RE: PO 4500123" from bob@client.com.au, 14 Dec, in dion\'s mailbox'
  );
  assert.strictEqual(T.findLine({ subject: 'Quote', from: null, date: null, mailbox: null, link: null }), 'Email: "Quote"');
  assert.strictEqual(T.findLine({ subject: 'Quote', from: null, date: '2026-12-01', mailbox: 'warrick' }), 'Email: "Quote" 1 Dec, in warrick\'s mailbox');
  assert.strictEqual(
    T.findLine({ subject: 'New RFQ', from: 'a@b.com', date: null, mailbox: 'accelerate_requests' }),
    'Email: "New RFQ" from a@b.com, in the requests inbox'
  );
  assert.strictEqual(T.findLine(null), '');
  // The subject is its own part, so the window can draw it in normal weight.
  const parts = T.findParts({ subject: 'Quote', from: 'a@b.com' });
  assert.deepStrictEqual(parts.filter((p) => p.subject).map((p) => p.text), ['Quote']);
});

test('the search box finds a row by the real subject and sender', () => {
  const d = list([
    { id: 'e1', title: 'Chase the Halifax order', find: { subject: 'RE: Purchase Order 4500123', from: 'jelena@ugl.com.au' } },
    { id: 'e2', title: 'Something else' }
  ]);
  assert.deepStrictEqual(T.buildView(d, { search: 'purchase order 45' }).queues[0].total, 1);
  assert.strictEqual(T.matches(d.items[0], { search: 'jelena@ugl' }), true);
  assert.strictEqual(T.matches(d.items[1], { search: 'purchase order' }), false);
});

test('Open in Outlook: the main process looks the link up by id and only ever gets an Outlook one', () => {
  const d = list([
    { id: 'e1', find: { subject: 'S', link: LINK } },
    { id: 'e2', find: { subject: 'S', link: null } },
    { id: 'e3' }
  ]);
  assert.strictEqual(T.outlookLinkFor(d, 'e1'), LINK);
  assert.strictEqual(T.outlookLinkFor(d, 'e2'), null);
  assert.strictEqual(T.outlookLinkFor(d, 'e3'), null);
  assert.strictEqual(T.outlookLinkFor(d, 'nope'), null);
  assert.strictEqual(T.outlookLinkFor(null, 'e1'), null);
  // A list altered after parsing still cannot open anything else.
  const bad = { ...d, items: [{ id: 'e1', find: { subject: 'S', link: 'https://example.com/' } }] };
  assert.strictEqual(T.outlookLinkFor(bad, 'e1'), null);
  assert.strictEqual(T.isOutlookLink(LINK), true);
  assert.strictEqual(T.isOutlookLink('https://outlook.office.com/mail/'), true);
  assert.strictEqual(T.isOutlookLink('https://outlook.live.com/mail/'), false);
  assert.strictEqual(T.isOutlookLink(null), false);
});

test('Copy subject hands the clipboard plain text, at most 500 characters', () => {
  assert.strictEqual(T.copyText('RE: PO 4500123'), 'RE: PO 4500123');
  assert.strictEqual(T.copyText('x'.repeat(900)).length, 500);
  assert.strictEqual(T.copyText(null), '');
  assert.strictEqual(T.copyText({ subject: 'x' }), '');
});
