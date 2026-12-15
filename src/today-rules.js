'use strict';

// Pure: the rules of the Tasks window's Today tab, the morning "day check" list
// that ACOMS.Controller stores (GET /api/launcher/day-check). Loaded by
// tasks.html as a plain script (window.acomsTodayRules), by today.js in the
// main process, and by the tests through require.
//
// The layout and the rules follow the day-check skill's own page
// (master-brain .claude/skills/day-check/scripts/page.js), so the page and the
// tab sort, group and mark a row the same way:
//   - two queues, "mine" (Yours) and "company" (The company);
//   - in each, four groups in this order: urgent and important, urgent,
//     important, everything else (Dion 2026-12-14: urgent is not always
//     important, but urgent is done first);
//   - a due date that is today or already past makes a row urgent, whatever
//     the list says.
//
// Days are the list's own "YYYY-MM-DD" strings, compared as calendar days
// (never as instants), so the time zone of this computer cannot move a row.

(function (root) {
  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

  const QUEUES = [
    { key: 'mine', name: 'Yours', sub: 'Things that are likely yours to do.' },
    {
      key: 'company',
      name: 'The company',
      sub: 'Things somebody at ACOMS has to do. The name in colour is who has it now, where that is known.'
    }
  ];

  // Clients waiting comes first, above everything (Dion, 2026-12-14: "our
  // company cares and prioritises our clients and their needs so if they need
  // something or are waiting on us that is our highest priority"). A row is in
  // it when Controller says a client is waiting, whatever its two marks say.
  const BANDS = [
    { key: 'b0', name: 'Clients waiting', hint: 'Longest wait first' },
    { key: 'b1', name: 'Urgent and important', hint: 'Do these first' },
    { key: 'b2', name: 'Urgent', hint: 'Quick to clear, on a clock' },
    { key: 'b3', name: 'Important', hint: 'Give these a day' },
    { key: 'b4', name: 'Everything else', hint: 'Lower down, nothing cut' }
  ];

  const SOURCES = { email: 'Email', task: 'Task', money: 'Money', brain: 'Brain', calendar: 'Calendar' };
  const SOURCE_ORDER = Object.keys(SOURCES);

  // Rows already dealt with: hidden unless "Show what I have dealt with" is on.
  // A row that became a task ('task') stays in view, saying "Task made".
  const DEALT = ['done', 'ignored', 'task-closed'];
  const STATES = ['open', 'done', 'ignored', 'task', 'task-closed'];

  // ── Days ───────────────────────────────────────────────────────────────────

  function isDay(value) {
    return typeof value === 'string' && ISO_DAY.test(value);
  }

  function dayNumber(iso) {
    return Math.round(Date.parse(`${iso}T00:00:00Z`) / 864e5);
  }

  // "Mon 14 Dec"
  function niceDay(iso) {
    if (!isDay(iso)) return '';
    const d = new Date(`${iso}T00:00:00Z`);
    return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  }

  // ── One row ────────────────────────────────────────────────────────────────

  function isUrgent(item, day) {
    if (!item) return false;
    if (item.urgent === true) return true;
    return isDay(item.due) && isDay(day) && item.due <= day;
  }

  function bandOf(item, day) {
    if (item && item.waiting === 'client') return 'b0';
    const u = isUrgent(item, day);
    const i = Boolean(item && item.important === true);
    if (u && i) return 'b1';
    if (u) return 'b2';
    if (i) return 'b3';
    return 'b4';
  }

  function stateOf(item) {
    return item && STATES.includes(item.state) ? item.state : 'open';
  }

  function isDealt(item) {
    return DEALT.includes(stateOf(item));
  }

  // The marker on the left of a row:
  //   late  - overdue, solid red ("Overdue", "3 days")
  //   today - outlined red
  //   soon  - tomorrow or within the week, amber ("Tomorrow" / "Wed")
  //   far   - a later date, plain
  //   none  - no date, grey
  function dueMarker(due, day) {
    if (!isDay(due) || !isDay(day)) return { tone: 'none', top: 'No date', sub: '' };
    const n = dayNumber(due) - dayNumber(day);
    if (n < 0) return { tone: 'late', top: 'Overdue', sub: `${-n} day${n === -1 ? '' : 's'}` };
    if (n === 0) return { tone: 'today', top: 'Today', sub: '' };
    const nice = niceDay(due);
    const [dow, ...rest] = nice.split(' ');
    if (n === 1) return { tone: 'soon', top: 'Tomorrow', sub: nice };
    if (n <= 7) return { tone: 'soon', top: dow, sub: rest.join(' ') };
    return { tone: 'far', top: rest.join(' '), sub: `${n} days` };
  }

  function sourceLabel(source) {
    return SOURCES[source] || (source ? String(source) : '');
  }

  // The text a search looks through: what the row shows.
  function itemText(item) {
    if (!item) return '';
    return [
      item.title,
      item.need,
      item.who,
      item.last,
      item.owner,
      item.money,
      item.job,
      sourceLabel(item.source),
      // The email's real subject and sender, so typing part of what Outlook
      // shows finds the row.
      item.find ? item.find.subject : '',
      item.find ? item.find.from : '',
      ...(Array.isArray(item.evidence) ? item.evidence : [])
    ]
      .filter((v) => v !== null && v !== undefined && v !== '')
      .join(' ')
      .toLowerCase();
  }

  // Someone outside ACOMS first, then due (no date last), then longest on the
  // list, then by title. Dion, 2026-12-14: "our company cares and prioritises
  // our clients and their needs so if they need something or are waiting on us
  // that is our highest priority". So inside every group a row whose last word
  // came from outside sits above the ones between colleagues.
  function compareItems(a, b) {
    const ao = a.origin === 'external' ? 0 : 1;
    const bo = b.origin === 'external' ? 0 : 1;
    if (ao !== bo) return ao - bo;
    const ad = isDay(a.due) ? a.due : '9999-99-99';
    const bd = isDay(b.due) ? b.due : '9999-99-99';
    if (ad !== bd) return ad < bd ? -1 : 1;
    const an = Number(a.daysOnList) || 0;
    const bn = Number(b.daysOnList) || 0;
    if (an !== bn) return bn - an;
    return String(a.title || '').localeCompare(String(b.title || ''));
  }

  // Longest wait first; a row with no date for the ask goes after the dated ones.
  function compareWaiting(a, b) {
    const as = isDay(a.waitingSince) ? a.waitingSince : '9999-99-99';
    const bs = isDay(b.waitingSince) ? b.waitingSince : '9999-99-99';
    if (as !== bs) return as < bs ? -1 : 1;
    return compareItems(a, b);
  }

  // ── Finding the email in Outlook ───────────────────────────────────────────
  // Rows are retitled, so the person could not find the real email (Dion,
  // 2026-12-15: "there is nothing to quickly copy paste into my outlook to
  // find something"). Controller sends `find`: the email's own subject, the
  // sender, the day, the mailbox it sits in, and an Outlook-on-the-web link
  // when the copy is in the signed-in person's own mailbox.

  const OUTLOOK_PREFIXES = ['https://outlook.office365.com/', 'https://outlook.office.com/'];
  // The most the clipboard is handed from this window in one go.
  const COPY_MAX = 500;

  // Only Outlook on the web may be opened from a row; anything else is no link.
  function isOutlookLink(url) {
    return typeof url === 'string' && OUTLOOK_PREFIXES.some((p) => url.startsWith(p));
  }

  const strOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

  function parseFind(f) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
    if (typeof f.subject !== 'string' || !f.subject.trim()) return null;
    return {
      // Word for word: the person pastes it into Outlook's search.
      subject: f.subject,
      from: strOrNull(f.from),
      date: isDay(f.date) ? f.date : null,
      mailbox: strOrNull(f.mailbox),
      link: isOutlookLink(f.link) ? f.link : null
    };
  }

  // The one line under the meta line, as parts so the subject can be drawn in
  // normal weight: [{ text, subject? }]. Empty when the row has no `find`.
  //   Email: "<subject>" from <from>, 14 Dec, in dion's mailbox
  function findParts(find) {
    if (!find || !find.subject) return [];
    const parts = [{ text: 'Email: "' }, { text: find.subject, subject: true }, { text: '"' }];
    const tail = [];
    if (find.from) tail.push(` from ${find.from}`);
    if (find.date) {
      const nice = niceDay(find.date).split(' ').slice(1).join(' ');
      tail.push(`${tail.length ? ',' : ''} ${nice}`);
    }
    if (find.mailbox) {
      const where = find.mailbox === 'accelerate_requests' ? 'the requests inbox' : `${find.mailbox}'s mailbox`;
      tail.push(`${tail.length ? ',' : ''} in ${where}`);
    }
    if (tail.length) parts.push({ text: tail.join('') });
    return parts;
  }

  function findLine(find) {
    return findParts(find)
      .map((p) => p.text)
      .join('');
  }

  // What "Copy subject" puts on the clipboard: plain text, capped.
  function copyText(text) {
    if (typeof text !== 'string') return '';
    return text.slice(0, COPY_MAX);
  }

  // The Outlook link of one row, looked up by id in the main process's own
  // copy of the list (the window never hands over an address). Null unless it
  // is an Outlook-on-the-web link.
  function outlookLinkFor(data, id) {
    if (!data || !data.enabled || id === undefined || id === null) return null;
    const item = (data.items || []).find((i) => i.id === String(id));
    const link = item && item.find ? item.find.link : null;
    return isOutlookLink(link) ? link : null;
  }

  // ── The answer from Controller ─────────────────────────────────────────────

  const arr = (v) => (Array.isArray(v) ? v : []);
  const str = (v) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));

  // Tidies GET /api/launcher/day-check into what the window draws, or
  // { enabled: false } for anything that is not a switched-on list. Nothing
  // here is trusted to be the right shape.
  function parseDayCheck(json) {
    if (!json || typeof json !== 'object' || json.enabled !== true) return { enabled: false };
    const run =
      json.run && typeof json.run === 'object'
        ? {
            status: ['RUNNING', 'DONE', 'FAILED'].includes(json.run.status) ? json.run.status : null,
            machine: str(json.run.machine),
            startedAt: json.run.startedAt || null,
            finishedAt: json.run.finishedAt || null,
            error: str(json.run.error)
          }
        : null;
    const items = arr(json.items)
      .filter((i) => i && typeof i === 'object' && i.id !== undefined && i.id !== null)
      .map((i) => ({
        id: String(i.id),
        key: str(i.key),
        queue: i.queue === 'company' ? 'company' : 'mine',
        urgent: i.urgent === true,
        important: i.important === true,
        // Business as usual: the person's own standing work (recurring tasks,
        // and lines they add). Controller sets it; the BAU switch shows only these.
        bau: i.bau === true,
        waiting: i.waiting === 'client' || i.waiting === 'colleague' ? i.waiting : null,
        waitingSince: isDay(i.waitingSince) ? i.waitingSince : null,
        daysWaiting: Number.isFinite(Number(i.daysWaiting)) && i.daysWaiting !== null ? Math.max(0, Math.floor(Number(i.daysWaiting))) : null,
        due: isDay(i.due) ? i.due : null,
        title: str(i.title),
        need: str(i.need),
        source: str(i.source),
        origin: i.origin === 'external' || i.origin === 'internal' ? i.origin : null,
        who: str(i.who),
        last: str(i.last),
        owner: str(i.owner),
        money: str(i.money),
        job: str(i.job),
        evidence: arr(i.evidence).map(str).filter(Boolean),
        // Older Controllers send no `find`: then null, and nothing new shows.
        find: parseFind(i.find),
        firstSeenDay: isDay(i.firstSeenDay) ? i.firstSeenDay : null,
        daysOnList: Math.max(0, Math.floor(Number(i.daysOnList) || 0)),
        state: STATES.includes(i.state) ? i.state : 'open',
        taskId: i.taskId ? String(i.taskId) : null
      }));
    return {
      enabled: true,
      day: isDay(json.day) ? json.day : null,
      listDay: isDay(json.listDay) ? json.listDay : null,
      run,
      shouldRun: json.shouldRun === true,
      read: str(json.read),
      readAt: json.readAt || null,
      items,
      handled: arr(json.handled)
        .filter((h) => h && typeof h === 'object')
        .map((h) => ({ title: str(h.title), note: str(h.note) })),
      noise: arr(json.noise)
        .filter((n) => n && typeof n === 'object')
        .map((n) => ({ label: str(n.label), count: Math.max(0, Number(n.count) || 0), note: str(n.note) })),
      checked: arr(json.checked).map(str).filter(Boolean),
      notChecked: arr(json.notChecked).map(str).filter(Boolean)
    };
  }

  // ── The header ─────────────────────────────────────────────────────────────

  function clockTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    let h = d.getHours();
    const m = String(d.getMinutes()).padStart(2, '0');
    const ampm = h < 12 ? 'am' : 'pm';
    h = h % 12 || 12;
    return `${h}:${m} ${ampm}`;
  }

  // { title, read, made, lines[] }: the lines are what a person must know
  // about how fresh the list is.
  function header(data) {
    if (!data || !data.enabled) return { title: 'Today', read: '', made: '', lines: [] };
    const day = data.day;
    const out = { title: day ? `Today, ${niceDay(day)}` : 'Today', read: data.read || '', made: '', lines: [] };
    const when = data.readAt ? clockTime(data.readAt) : '';
    if (data.listDay) {
      out.made = data.listDay === day ? `List made${when ? ` at ${when}` : ''} today.` : `List made ${niceDay(data.listDay)}${when ? ` at ${when}` : ''}.`;
    }
    if (!data.listDay) out.lines.push("No list has been made yet. Today's has not run yet.");
    else if (day && data.listDay < day) out.lines.push(`This is the list from ${niceDay(data.listDay)}. Today's has not run yet.`);
    const run = data.run;
    if (run && run.status === 'RUNNING') out.lines.push(`Today's list is being made on ${run.machine || 'another computer'}.`);
    if (run && run.status === 'FAILED') out.lines.push(`Today's run failed: ${run.error || 'no reason given'}. It will be tried again.`);
    return out;
  }

  // ── What the tab shows ─────────────────────────────────────────────────────

  // filters: { source: '' | 'email' | ..., origin: '' | 'external' | 'internal',
  //            search: '', showDealt: bool, show: { mine: null | 'b1'..'b4', company: ... } }
  function matches(item, f) {
    if (f.source && item.source !== f.source) return false;
    if (f.origin && item.origin !== f.origin) return false;
    const q = String(f.search || '').trim().toLowerCase();
    if (q && !itemText(item).includes(q)) return false;
    return true;
  }

  function buildView(data, filters) {
    const f = {
      source: '',
      origin: '',
      search: '',
      showDealt: false,
      bau: false,
      show: {},
      ...(filters || {})
    };
    const all = data && data.enabled ? data.items || [] : [];
    const day = data && data.day;
    const dealtCount = all.filter(isDealt).length;
    // The rows in play: dealt-with ones only when asked for.
    const base = all.filter((i) => f.showDealt || !isDealt(i));

    const types = SOURCE_ORDER.filter((k) => base.some((i) => i.source === k)).map((k) => ({
      key: k,
      label: SOURCES[k],
      count: base.filter((i) => i.source === k).length
    }));
    // A source the list knows and this file does not still gets a chip.
    for (const i of base) {
      if (i.source && !SOURCES[i.source] && !types.some((t) => t.key === i.source)) {
        types.push({ key: i.source, label: i.source, count: base.filter((x) => x.source === i.source).length });
      }
    }
    const from = {
      external: base.filter((i) => i.origin === 'external').length,
      internal: base.filter((i) => i.origin === 'internal').length
    };

    const shown = base.filter((i) => matches(i, f));
    const queues = QUEUES.map((q) => {
      // The BAU switch narrows the Yours side only (Dion, 2026-12-14: "just a
      // normal my day thing with just stuff that is my job"). The company side
      // is left as it is.
      const mine = shown.filter((i) => i.queue === q.key && (!(f.bau && q.key === 'mine') || i.bau));
      const show = f.show && BANDS.some((b) => b.key === f.show[q.key]) ? f.show[q.key] : null;
      const bands = BANDS.map((b) => ({
        ...b,
        // Clients waiting is ordered by how long they have waited, not by due date.
        items: mine.filter((i) => bandOf(i, day) === b.key).sort(b.key === 'b0' ? compareWaiting : compareItems)
      }));
      const tiles = {};
      for (const b of bands) tiles[b.key] = b.items.length;
      return {
        ...q,
        show,
        tiles,
        total: mine.length,
        bauCount: q.key === 'mine' ? shown.filter((i) => i.queue === 'mine' && i.bau).length : 0,
        bauOn: q.key === 'mine' && Boolean(f.bau),
        // A group left empty hides; a chosen tile shows only its group.
        bands: bands.filter((b) => b.items.length > 0 && (!show || show === b.key))
      };
    });

    return {
      all: all.length,
      base: base.length,
      shown: shown.length,
      dealtCount,
      types,
      from,
      queues,
      filtering: Boolean(f.source || f.origin || String(f.search || '').trim())
    };
  }

  // What a row offers:
  //   'open'  - Done / Add to my tasks / Give to a person / ACOMS task / Not ours
  //   'task'  - "Task made" and Reopen
  //   'dealt' - what happened to it, dimmed, and Reopen
  function rowMode(item) {
    const s = stateOf(item);
    if (s === 'task') return 'task';
    if (DEALT.includes(s)) return 'dealt';
    return 'open';
  }

  function dealtLabel(item) {
    switch (stateOf(item)) {
      case 'done':
        return 'Done';
      case 'ignored':
        return 'Not ours';
      case 'task-closed':
        return 'Task closed';
      case 'task':
        return 'Task made';
      default:
        return '';
    }
  }

  // ── Counts ─────────────────────────────────────────────────────────────────

  // Open rows only: { mine, company, urgentImportant }.
  function openCounts(data) {
    const out = { mine: 0, company: 0, urgentImportant: 0 };
    if (!data || !data.enabled) return out;
    for (const i of data.items || []) {
      if (stateOf(i) !== 'open') continue;
      if (i.queue === 'company') out.company += 1;
      else out.mine += 1;
      if (bandOf(i, data.day) === 'b1') out.urgentImportant += 1;
    }
    return out;
  }

  // ── The "list is ready" pop-up ─────────────────────────────────────────────

  // Decides the one card a day that says today's list is ready.
  //   data          - parseDayCheck's answer
  //   lastAnnounced - the day this PC last announced (store), or null
  //   quiet         - Controller is muted or it is quiet hours: postpone
  // Returns { show, record, card }: `record` is the day to remember as
  // announced (or null to remember nothing), `card` the card's words.
  function readyDecision({ data, lastAnnounced = null, quiet = false } = {}) {
    const none = { show: false, record: null, card: null };
    if (!data || !data.enabled || !isDay(data.day)) return none;
    const ready = data.run && data.run.status === 'DONE' && data.listDay === data.day;
    if (!ready) {
      // The very first poll on this PC, with an older list: say nothing, but
      // remember that list as seen, so only a NEW day is ever announced.
      if (!lastAnnounced && isDay(data.listDay)) return { ...none, record: data.listDay };
      return none;
    }
    if (lastAnnounced && lastAnnounced >= data.day) return none;
    if (quiet) return none; // postponed, not dropped: the next poll asks again
    return { show: true, record: data.day, card: readyCard(openCounts(data)) };
  }

  function readyCard(counts) {
    return {
      label: 'Day check',
      title: "Today's list is ready",
      body: `${counts.mine} yours, ${counts.company} for the company. ${counts.urgentImportant} urgent and important.`
    };
  }

  // ── Actions ────────────────────────────────────────────────────────────────

  const ACTION_STATE = {
    'today:done': 'done',
    'today:ignore': 'ignored',
    'today:reopen': 'open',
    'today:task-mine': 'task',
    'today:task-person': 'task',
    'today:task-company': 'task'
  };

  // The POST body for an action, or null if it is not a valid one.
  function actionBody(action) {
    if (!action || typeof action !== 'object' || !ACTION_STATE[action.type]) return null;
    if (action.id === undefined || action.id === null || action.id === '') return null;
    const verb = action.type.slice('today:'.length);
    if (verb === 'task-person') {
      if (typeof action.assigneeId !== 'string' || !action.assigneeId) return null;
      return { action: verb, assigneeId: action.assigneeId };
    }
    if (verb === 'task-company') {
      if (action.stream !== 'CRITICAL' && action.stream !== 'ROUTINE') return null;
      return { action: verb, stream: action.stream };
    }
    return { action: verb };
  }

  // The row shows its new state at once; the next poll is the truth.
  function applyOptimistic(data, action) {
    if (!data || !data.enabled || !action || !ACTION_STATE[action.type]) return data;
    const id = String(action.id);
    return {
      ...data,
      items: (data.items || []).map((i) => (i.id === id ? { ...i, state: ACTION_STATE[action.type], _pending: true } : i))
    };
  }

  // Every 15 s while the Tasks window is open, every 60 s otherwise; slower
  // when this Controller has no list (it is asked again, in case it gains one).
  function pollIntervalMs({ windowOpen = false, status = 'ok' } = {}) {
    if (status === 'unavailable' || status === 'disabled') return 5 * 60 * 1000;
    if (status === 'signIn') return 60 * 1000;
    return windowOpen ? 15 * 1000 : 60 * 1000;
  }

  // ── "Give to a person" picker ──────────────────────────────────────────────

  function personName(a) {
    return a ? `${a.firstName || ''} ${a.lastName || ''}`.trim() : '';
  }

  // Type-ahead over the assignees list: every word typed must start a word of
  // the name (or appear in it); names that start with the text come first.
  function filterPeople(people, query, limit = 8) {
    const q = String(query || '').trim().toLowerCase();
    const list = (people || []).filter((p) => p && p.id && personName(p));
    const sorted = [...list].sort((a, b) => personName(a).localeCompare(personName(b)));
    if (!q) return sorted.slice(0, limit);
    const words = q.split(/\s+/);
    const hits = sorted.filter((p) => {
      const name = personName(p).toLowerCase();
      return words.every((w) => name.includes(w));
    });
    hits.sort((a, b) => {
      const as = personName(a).toLowerCase().startsWith(q) ? 0 : 1;
      const bs = personName(b).toLowerCase().startsWith(q) ? 0 : 1;
      return as - bs;
    });
    return hits.slice(0, limit);
  }

  const api = {
    QUEUES,
    BANDS,
    SOURCES,
    isDay,
    niceDay,
    isUrgent,
    bandOf,
    stateOf,
    isDealt,
    dueMarker,
    sourceLabel,
    itemText,
    compareItems,
    compareWaiting,
    parseDayCheck,
    OUTLOOK_PREFIXES,
    COPY_MAX,
    isOutlookLink,
    parseFind,
    findParts,
    findLine,
    copyText,
    outlookLinkFor,
    header,
    matches,
    buildView,
    rowMode,
    dealtLabel,
    openCounts,
    readyDecision,
    readyCard,
    actionBody,
    applyOptimistic,
    pollIntervalMs,
    personName,
    filterPeople
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.acomsTodayRules = api;
})(typeof window !== 'undefined' ? window : this);
