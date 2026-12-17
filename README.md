# ACOMS Launcher

One Mac Dock icon for all your ACOMS web portals.

- Click the Dock icon → a small **picker** window lists every portal.
- Click a portal → it opens in its **own window**.
- Click the Dock icon again → the picker comes back, so you can open another.
- Pick a portal that's **already open** → it just jumps to the front (it does
  not reload).
- A **green dot** next to a portal means it's currently open.
- Closing all the windows does **not** quit the app — the Dock icon stays
  ready.
- **Cross-app links stay in the launcher.** A link from one portal to another
  (e.g. opening a job from WIP in GIS) switches to that portal's window — it
  doesn't escape to a browser tab.
- Links to **outside** websites (not one of your portals) open in your
  **normal default browser**.
- A separate **Quick Note** button (top of the picker) jumps straight to a
  fresh note in ACOMS.Controller, in its own small window, so you can jot
  something down fast.

This is a personal app for you. It is not sold or code-signed, so macOS will
warn you the first time you open it — there's a one-time "right-click → Open"
step covered below.

---

## Installing it

Download the installer from the
[latest release](https://github.com/acceleratecontroller/ACOMS.Launcher/releases/latest)
and run it. That's the whole thing — you do not need Node, GitHub Desktop, or
a terminal.

- **Windows** — `ACOMS Launcher Setup <version>.exe`. Windows SmartScreen
  shows a blue "Windows protected your PC" box the first time, because the app
  isn't signed with a paid certificate. Click **More info** -> **Run anyway**.
- **macOS** — `ACOMS Launcher-<version>.dmg`. Drag it into Applications. The
  first time, macOS says it's from an "unidentified developer" (same reason):
  **right-click** the app -> **Open** -> **Open**. After that it opens
  normally. If macOS still refuses, **System Settings -> Privacy & Security**
  -> **Open Anyway**.

The portals themselves are not installed — they're the same web apps on
Vercel, loaded over the network. Only this shell lives on your machine, and
you sign in to each portal exactly as you would in a browser.

---

## Notifications

**The launcher draws its own pop-ups.** Notifications appear as cards in the
bottom-right corner of your main screen, drawn by the launcher itself — not
handed to Windows or macOS. That is deliberate: Windows notifications turned
out to be switched off on most people's PCs, so they were quietly landing in a
side panel nobody opens. The cards don't depend on any Windows setting, Do Not
Disturb included, and they never take the keyboard away from what you're typing.

Click a card to go to the thing it is about; hover and press × to dismiss it.
Cards clear themselves after about nine seconds (resting the mouse on them
holds them), except a task reminder, which stays until you deal with it. A blue
stripe is a chat message, green is something waiting on you in a portal, amber
is a task reminder. Be aware they also show while you are presenting or sharing
your screen.

Portals that offer a `summary` endpoint (see `portals.json`) are checked every
five minutes for things waiting on **you** — approvals in your queue, tasks
due, that sort of thing. When something new turns up you get a normal Windows
or macOS notification; clicking it opens that portal's window **at the
record**, not just at the front page.

### Task reminders

Tasks are not like approvals. An approval arrives once and you are told once.
A task that is due today is still due tomorrow, so tasks get **reminded**
rather than announced: **twice a day**, once in the morning and once in the
early afternoon, for as long as anything is overdue or due today.

The times move a little each day rather than landing at the same minute
forever — a notification that arrives at exactly 8:00 every morning stops
being read. However many tasks are waiting, it is **one** notification: it
names the most overdue few, counts the rest, and clicking it opens the Task
Manager.

On Windows it stays on screen until you deal with it, rather than fading after
a few seconds. Quiet hours hold a reminder back until they end rather than
cancelling it, and a reminder due while the machine was off arrives when you
come back.

**"New" means new since the launcher started watching.** The first time a
portal is checked, whatever is already open is recorded quietly and you are
not told about it — otherwise a fresh install would greet you with every
approval and overdue task you already knew about. From then on you hear about
things as they turn up. Something that stays open does not come back round and
interrupt you a second time; if it is resolved and later raised again, that is
a genuinely new event and you will be told.

What you'll see in the picker, on the right of each portal card:

| | Meaning |
|---|---|
| a red count | that many things are waiting on you |
| **Sign in** | that portal logged you out — it can't tell you anything until you open it and sign in again |
| **Muted** | you turned this portal's notifications off |
| **?** | couldn't reach the portal (usually just the network) |

The "Sign in" state matters: an expired session is shown rather than quietly
reported as zero, because "nothing waiting" and "I can't see" look identical
otherwise.

The header line summarises the total, the tray tooltip carries it too, and the
tray menu has **Check portals now** if you don't want to wait for the next
five-minute tick.

### ACOMS Tasks (company tasks)

Some tasks belong to the company rather than to a person — "this job needs a
plan view made", "approve this job request", "this certificate expires soon".
They sit in Controller's **ACOMS Tasks** queue until an admin or manager
takes one. The launcher makes sure nobody misses them:

- An unclaimed task **has a card on every admin's and manager's PC** that
  **stays on screen until it is clicked** — and comes back after a restart or
  a reboot, because the task is still unclaimed. Closing it with × keeps it
  down for a while, not for good.
- If nobody has claimed it after **four hours**, it pops up again, and keeps
  doing so until someone does. (The server rolls the task's id every four
  hours; the launcher has no timer of its own, so every PC agrees.)
- More than three unclaimed at once become **one card with the count**, so the
  corner never fills up with cards pushing each other off.
- **Click it** and the launcher first asks Controller whether it is still up
  for grabs. If it is, or if it is already yours, the queue opens with that
  task highlighted and an "I'll take it" button ready. If **someone else got
  there first**, the card just changes to "*JD has claimed this*" and fades —
  the app does not open.
- If someone takes it while the card is sitting on your screen, the next
  poll swaps the card for that same note and lets it fade.

These cards follow quiet hours and mute like everything else.

### Turning it down

The **⚙** button in the picker header opens the settings:

- **Notify me about** — untick any portal to mute it. Muted portals are still
  checked (so the count is right when you unmute) but never interrupt you.
- **Quiet hours** — set a start and end time and nothing will interrupt you
  between them. The range may cross midnight, so `18:00` to `07:00` works as
  you'd expect. Counts still update during quiet hours; you just aren't
  interrupted, and you won't get a backlog of overnight notifications dumped
  on you at 7am.

Both settings live on your machine, in the app's own data folder.

---

## Chat

Every message and file is kept for good (only its sender can delete one). A chat
opens on the newest 50; scroll up and the rest loads a page at a time, back to
the first. `npx electron scripts/chat-history-check.js` checks this against the
fake Controller with 1,250 messages.

The 💬 button at the top of the picker opens a chat window: everyone else who
runs the launcher is listed down the left with a green dot when they are
online, and you message them one to one. A number on the button (and in the
tray tooltip) is how many messages you haven't read.

**The ! button** (1.0.62): at the top of a one-to-one chat, beside the call
buttons. One click asks that person for their attention: a big orange
exclamation mark comes up from the bottom of their screen with your name beside
it, shakes, beeps twice, and keeps giving a short buzz until they deal with it.
Clicking the mark or the name opens the chat; the round x dismisses it. The
conversation keeps a line saying it was sent. The button then sits out 30
seconds (the server enforces the same wait), and it is not offered in rooms.
Someone on a Launcher older than 1.0.62 gets an ordinary message that says
"Wants your attention" instead of the big alert.

**Copying** (1.0.61): highlight any text in a conversation and it is copied
straight away, ready to paste with Ctrl+V somewhere else. Double-click a
message to copy all of its words. A small "Copied" tag by the pointer says it
worked. Right-click and Copy still work as before.

When someone writes to you a notification pops up; clicking it opens the chat
at that conversation. Messages left while your launcher was closed are summed
up in one notification when it next starts. The conversation you are actually
looking at never notifies — but it does if the chat window is merely open
behind something else.

**Chat is not optional.** If you have the launcher, you are on chat: there is no
setting to leave it, and the mute list and quiet hours under ⚙ do not apply to
messages from people (they still apply to portal notifications). Windows' and
macOS's own Do Not Disturb still does, because that belongs to the operating
system.

Where it lives: the launcher has no server of its own, so conversations are
stored in ACOMS.Controller and the launcher is a client of its `/api/chat/*`
routes, signed in as you by the same Controller login the portal window uses.
You appear in other people's lists the first time your launcher runs while you
are signed in to Controller — if chat says **Sign in**, that is what it needs.
Only the people in a conversation can read it. Nothing anyone types is written
to disk on your computer; the launcher re-reads conversations from the server.

It checks for new messages every 3 seconds while you are in the chat window
and every 5 otherwise, so a message reaches the other person within about five
seconds whatever they are doing.

Links in a message are clickable, and a link to an ACOMS portal opens in that
portal's window like any other cross-portal link — paste a job's address to
point someone at it.

## Calls

In a one-to-one conversation the two buttons at the top right ring the other
person: the phone is a voice call, the camera a video call. Their Launcher
rings with Answer, Answer with video and Decline, in front of everything, even
when chat is closed. If you have two computers, both ring and you talk on the
one you answer.

In a call: **Mute**, **Camera on / off**, **Share screen** (pick a whole screen
or one window from the pictures; **Stop sharing** is always there while you
share), **Settings** (which microphone, speaker and camera; remembered for next
time) and **Hang up**. A voice call can turn the camera on part way through and
a video call can turn it off. Their shared screen takes the big picture, with
the camera pictures in a strip beside it (below it in a narrow window), so
nothing covers what they share. **Hide** on your own picture takes it away
(they still see you); **Show my preview** brings it back. Computer sound is
not shared.

**Calls in a room** (1.0.60): the same two buttons at the top of a room start a
call that rings everyone in the room. Up to 5 people can be in it at once.
While a call is going the room shows a green **Join call** button with how many
are in it, so anyone in the room can join late, or leave and come back; the
call ends when the last person leaves, and the room gets one line saying how
long it ran and who was in it. Each person has their own tile: their camera, or
their name with a line that grows as they talk. The speaker button on a tile
turns that one person's sound off on your computer only (for two people sitting
in the same room); they still hear you and are told. One person shares a screen
at a time: it takes the big picture and the tiles move beside it. Each computer
connects straight to each of the others, so a call's picture quality is lowered
a little once three or more are in it.

**Check microphone and camera** (under your name in chat, and in a call's
Settings) shows a level bar that moves when you speak, plays a test sound on
the speaker you pick, and shows your camera, with plain words if one is
missing or blocked. If nothing is picked the computer's default is used, and
the call follows it when you plug a headset in. A Bluetooth headset's
"Hands-Free" microphone gets a tip: it makes everything sound like an old
phone.

When the connection is weak a small set of bars says whose it is ("Your
connection is weak" or "JD's connection is weak"). Voice comes first: on a
starved connection your camera pauses by itself (turn it back on when it is
better), and while your call window is minimised the other side stops
sending you pictures.

Every call leaves a line in the conversation: "Voice call, 12 min", "Missed
video call". A call you missed also pops up, with **Call back** on the line.
Someone offline can still be rung: it rings for 45 seconds and leaves them a
missed call.

**The other person needs Launcher 1.0.57 or later.** Until they update, the
buttons are greyed out and say so when you point at them.

**First call on a Mac:** macOS asks once whether ACOMS Launcher may use the
microphone, and once for the camera. Screen sharing can only be allowed in
System Settings, Privacy & Security, Screen Recording: switch ACOMS Launcher
on there, then quit and reopen the Launcher. The call window says this when it
is needed. If the microphone is refused or there isn't one, you can still
listen.

**"Could not connect"** means the two computers could not reach each other on
the networks they are on (some work, hotel and phone networks block it). The
voice and video go straight between the two Launchers, and ACOMS.Controller only
carries the ringing; the cure for those networks is a relay server (Cloudflare's)
that is not switched on yet. Please report it when you see it, with where you
both were. A small **Direct** or **Relayed** label in the call says which way
the call went.

The screen stays awake during a call. Closing the call window hangs up, and
quitting the Launcher mid-call ends the call properly first. An update that
is ready waits until the call ends, then installs.

**Windows Firewall** may ask "Do you want to allow public and private networks
to access this app?" the first time a computer makes or takes a call: the
call opens network ports for a direct connection. Allow needs an
administrator. Cancel blocks incoming connections to the Launcher only; calls
are expected to still connect (each side's outgoing traffic is allowed, and the
relay, once switched on, needs only outgoing traffic), but this has not yet
been tried between two real PCs.

For developers: `node scripts/call-smoke.js` runs two Launchers from source on
one PC with Chromium's fake camera and microphone, against the fake Controller
(`test/fake-controller.js`) or, with `CALL_SERVER=controller`, ACOMS.Controller's
real call routes (its `npm run calls:dev`). It proves a full call (ring, answer,
camera, screen share, mute, look away, hang up, quality numbers), decline,
cancel, missed, busy, quitting mid-call and the device check; with a local relay
(node-turn) it proves relayed calls, "Could not connect" and recovery after the
relay drops (fake Controller only). `CALL_SERVER=controller node
scripts/call-smoke.js room` runs THREE Launchers in one room call against the
real routes (the fake has no rooms): all three hear each other, mute, one
person muted for me only, a screen share seen by both others, one leaving and
joining again, and the last one out ending it. It does not prove two computers on
different networks, Cloudflare's relay, macOS permissions, or real headsets and
cameras.

## Tasks

ACOMS.Controller's Task Manager as a window of the launcher's own, so it opens
the moment you click it: a blue ✓ icon in the system tray, beside chat's. A red
dot on it means tasks of yours are overdue (the count is in the tooltip);
right-click for **New task…** and **New quick note…**. The dot counts what's
yours: Quick Tasks, Recurring Tasks and the company tasks you've claimed.

- **Today** — the morning "day check" list (see [Today: the day check](#today-the-day-check)
  below). The first tab, shown only when Controller has a list switched on.
- **Quick Tasks** — one line per task, in five groups: Overdue, Today, Next 7
  days, Later, No date (the last two start folded). The list can also be
  grouped by job or by label.
  - **Adding**: type in the box at the top and press Enter. It is yours and due
    tomorrow unless you say otherwise: `ring Bob friday A1209 !` is due Friday,
    tagged to A1209 and high priority (dates are read the way chat reads them;
    a line under the box shows what it understood). **Full form** or Ctrl+N
    for every field.
  - **Finding**: Ctrl+F searches title, job, label and notes. The filters carry
    counts. **No date** turns red when an undated task has not been touched
    for over a week; **Stale** is anything open and unchanged for 30 days.
  - **A task**: click it and it opens in a panel at the side. Changes save as
    you make them: one-click dates (Today, Tomorrow, Next Monday, In 2 weeks,
    No date), progress, priority, job, label, owner, notes. It also lists the
    other open tasks on the same job. The job opens in WIP, the source email
    in ACOMS.Email.
  - **Week**: Overdue, today and the next four weekdays, then Later. Drag a
    task onto a day to give it that date.
  - **Re-plan**: the overdue tasks (then undated ones not looked at in a
    week), one at a time, oldest first, each dealt with in one key: Done,
    Today, Tomorrow, Next Monday, Waiting, No date, Not needed. Clicking the
    task reminder opens here.
  - Keys on a task: Up / Down walk the list (the side panel follows when it is
    open), Space completes it, T / M / W move it to today, tomorrow or next
    Monday, Esc closes the panel.
  - Re-plan shows the whole task, every field the side panel has, and each
    saves as it is changed. The task stays on screen while it is edited; a
    re-plan button (or Next) moves on.
  - "Waiting 13d" on a task in Awaiting Response, counted from the day its
    status changed (Controller's `waitingSince`).
  - The job's WIP stage in the panel; a task on an invoiced, cancelled or lost
    job gets an amber tag on the line. Stages come from Controller's
    `/api/tasks/job-stages`, asked when the tagged jobs change and every ten
    minutes. A job WIP does not answer for shows nothing.
  - "Added by" in the panel, and "from <name>" on the line when someone else
    added it. It is who created the task (matched to OS's staff list by
    sign-in identity) or the app that raised it; hand-overs are not recorded.
- **ACOMS Tasks** — the company queue the apps raise (job approvals, GIS
  views, the requests inbox…): **I'll take it**, **Release**, **Done**, **Not
  needed** (with a reason), **Reopen**. The title opens where the work is done;
  the A-number opens the job in WIP. Admins and managers can act on it.
- **Recurring Tasks** — list or calendar, the page's filters; ✓ marks one done
  and Controller works out the next due date.
- **Quick Notes** — your own notes. They save as you type; a note left empty
  is thrown away. ✓ on a note turns it into a task.

Ctrl+1–5 switch tabs (Ctrl+1 is Today, when it shows); Ctrl+N starts a new
one of whatever the tab holds. The
✅ button at the top of the picker opens it too (the way in on a Mac, which has
no tray).

Where it lives: nothing is stored on your computer. The tasks stay in
Controller, so the page and the window always agree; the launcher reads them
all in one call (`GET /api/tasks/sync`), checks every few seconds while the
window is open (and once a minute otherwise, for the red dot), and sends each
change through the same routes the page uses. A change shows straight away;
if Controller refuses it, the list goes back and the window says why. Like
chat, it rides your Controller sign-in — if it says **Sign in**, that is what
it needs.

Admins only for now: the tray icon appears once Controller says you are an
admin, and no one else sees it.

### Today: the day check

The morning run-down (the day-check skill: every mailbox, every task, the
calendar, the money lines and the brain's open loops, sorted) is stored in
Controller, and the Tasks window shows it as its first tab, **Today**. The
tab is not there at all unless Controller's `GET /api/launcher/day-check`
answers `enabled: true`; a Controller without the route (404 / 405) or one
that answers `enabled: false` means no tab and nothing else happens.

- The top says the day, what was read and when the list was made. An older
  list says so plainly ("This is the list from Sat 12 Dec. Today's has not run
  yet."), as do a run in progress ("being made on DionWorkPC") and a failed
  one ("It will be tried again").
- Two queues, **Yours** and **The company**, side by side when the window is
  wide and stacked when it is not. Each has four groups: Urgent and important,
  Urgent, Important, Everything else (folded). A row due today or earlier is
  urgent, whatever the list says.
- Four count tiles per queue: click one to see only that group, click it again
  (or **Show all**) to see them all. **Type** chips (Email, Task, Money,
  Brain, Calendar: only the kinds on the list) and **From** chips (Outside /
  Inside ACOMS) narrow both queues, and the tile and group counts follow
  them. Ctrl+F or the box at the top searches the rows.
- Each row: the due marker on the left (Overdue in solid red, Today outlined
  red, the coming week amber, later plain, No date grey), the title, what it
  needs, who it is from and who had the last word, who has it now, money, job,
  how many days it has been on the list, and its evidence (folded).
- A row about an email also says which email it is, under the meta line:
  `Email: "<its own subject>" from <sender>, 14 Dec, in dion's mailbox`, since
  the row's title is reworded. **Copy subject** puts that subject, word for
  word, on the clipboard to paste into Outlook's search (the button says
  **Copied** for a moment). **Open in Outlook** shows only when the email is in
  your own mailbox and opens it in Outlook on the web in the browser; otherwise
  the line says "Search this subject in Outlook". Older Controllers send no
  email details, and then nothing extra shows.
- The buttons on every row are always shown: **Done**, **Add to my tasks**,
  **Give to a person** (type a name, Up / Down and Enter), **ACOMS task**
  (Critical or Routine) and **Not ours**. A row made into a task says **Task
  made**. Rows dealt with hide; **Show what I have dealt with** brings them
  back, dimmed, each with **Reopen**.
- Under the queues: Already handled, Noise (with counts), Checked and Not
  checked.

The list is read every 15 seconds while the Tasks window is open and once a
minute otherwise (every five minutes while Controller has no list). The
buttons post to `POST /api/launcher/day-check/items/:id`; a refused one puts
the row back and says why at the top of the window. Like the rest of the
window it rides your Controller sign-in.

**The "list is ready" card.** When today's run has finished, one card says so:
"Today's list is ready: 3 yours, 5 for the company. 2 urgent and important."
It stays until clicked, and clicking it opens the Tasks window on Today. It
comes once a day per computer (the day is remembered in `launcher-state.json`).
A Launcher installed today says nothing about yesterday's list. Muting
Controller or quiet hours hold the card back until they end; they do not drop
it.

Switching it off: `"dayCheck": false` in the `tasks` block of `portals.json`.
It is on by default wherever the Tasks window is; `"dayCheck"` can also name a
different route path.

### Starting the morning run on a computer

This is the one place the Launcher starts a program of its own. On a computer
set up for it, when Controller says today's list is wanted and not made yet
(`shouldRun: true`), the Launcher runs:

```
node <brain>\scripts\day-check-run.js --from-launcher
```

hidden, in the background, and does not wait for it: Controller says when the
run has finished. It is asked about 20 seconds after the Launcher starts and
after the computer wakes, so a PC that was off at 6am catches up when it comes
on. The rules (`src/day-check-runner.js`):

- **Only on a computer with the file** `%USERPROFILE%\.acoms\day-check.json`
  (on a Mac `~/.acoms/day-check.json`) reading
  `{ "brain": "C:\\Dev\\master-brain" }`: an absolute path to a master-brain
  folder that has `scripts/day-check-run.js`. Without it nothing is run.
  Most computers do not have it.
- Never twice within 30 minutes on one computer, a failed start included.
- `node` is found on PATH. The command is fixed: nothing Controller sends goes
  into it, and no shell is used.
- What it prints is kept in `day-check-run.log` in the Launcher's settings
  folder (`%APPDATA%\acoms-launcher` on Windows), cut back once it passes about 1 MB.

**To turn it off on a computer, delete `day-check.json`.**

## Updates

The launcher keeps itself current. It checks shortly after startup, every
30 minutes after that, and again whenever the machine wakes from sleep.

- **Windows** — it downloads the update quietly in the background, then tells
  you it's ready. It never restarts on you mid-job: click **Restart** in the
  picker's footer (or **Restart to update** in the tray menu) when it suits.
  The update then applies quietly and the launcher reopens itself — you won't
  be walked through the installer again. (The full installer only appears the
  first time you set it up.)
- **macOS** — it tells you an update exists and gives you a **Download**
  button to the release page. It can't apply the update itself, because
  macOS only lets a *signed* app update in place and these builds are
  unsigned. Signing is a future step.

The current version is always in the bottom-right of the picker, next to a
**Check** button if you'd rather look now than wait.

---

## Working on the app (developers only)

You only need this if you're changing the launcher itself.

```bash
npm install     # once
npm run dev     # run from source
```

Updates are disabled when running from source — there's nothing to update to.

### Cutting a release

Releases are built by GitHub Actions, not on your machine. Both installers
come out of one CI run, so Windows and macOS can never drift apart:

1. Bump `"version"` in `package.json`.
2. Commit it, then tag and push:

   ```bash
   git tag v1.1.0
   git push origin v1.1.0
   ```

3. `.github/workflows/release.yml` builds the Windows `.exe` and the macOS
   `.dmg` and attaches them to a GitHub Release, along with `latest.yml` and
   `latest-mac.yml`.

> Those two `.yml` files are what an installed app reads to notice a new
> version. If they aren't attached to the release, nothing updates.

You can still build locally (`npm run build:win` / `npm run build`) to check
packaging, but don't hand those installers around — a locally built one isn't
part of the update chain.

---

## Changing the portal list later

The portal list lives in **`portals.json`** at the top of the project. You can
add, remove, or rename portals without touching any app code.

Each portal looks like this:

```json
{
  "id": "acoms-os",
  "name": "ACOMS.OS",
  "tagline": "People & identity",
  "url": "https://acoms-os.vercel.app"
}
```

- **`id`** — a short unique nickname (lowercase, no spaces). Keep it unique.
- **`name`** — what shows on the card.
- **`tagline`** — the small grey line under the name.
- **`url`** — the web address to open.

> ⚠️ The email, GIS and Controller URLs were **best guesses** during setup.
> Double-check they point at the right deployments and fix them here if not.

After editing `portals.json`:

1. Save the file.
2. If you edited it directly on the Mac, just **rebuild**: `npm run build`,
   then replace the app in Applications with the freshly built one.
3. If the change was made in the repo by someone else, first **pull** the
   latest in GitHub Desktop (**Fetch origin → Pull origin**), then run
   `npm run build` again.

### The Quick Note buttons

`portals.json` also has a `quickNote` block that powers the amber split button
at the top of the picker — **New Note** and **View Notes**:

```json
"quickNote": {
  "new": {
    "label": "New Note",
    "url": "https://acoms-controller.vercel.app/tasks?tab=notes&compose=1"
  },
  "view": {
    "label": "View Notes",
    "url": "https://acoms-controller.vercel.app/tasks?tab=notes"
  }
}
```

- **New Note** → `?tab=notes&compose=1` opens Controller's Quick Notes tab and
  starts a fresh note automatically.
- **View Notes** → `?tab=notes` opens the Quick Notes tab so you can browse
  what you've written.

The auto-open-a-note behaviour needs the matching Controller update
**deployed** (it is, as of this feature). Change the `label`s or `url`s to suit,
or drop either half (`new` / `view`) to show only one. Remove the whole
`quickNote` block to hide the buttons entirely.

---

## The app icon

The Dock / taskbar icon is **`build/icon.png`** (1024×1024). `npm run build`
turns it into the proper Mac `.icns` and Windows `.ico` automatically — you
don't have to do anything.

To change the icon, just replace `build/icon.png` with any square (ideally
1024×1024) PNG and rebuild. The editable vector source is `build/icon.svg` if
you'd rather tweak the shapes/colours.

---

## How it behaves on Windows

Windows has no Dock, so the launcher lives in the **system tray** — the
cluster of icons next to the clock (click the "^" arrow to see hidden ones).

- **Open a portal:** the picker appears on launch; click a portal and it opens
  in its own window (the picker tucks away).
- **Bring the picker back:** click the ACOMS icon in the system tray. It pops
  up above the taskbar.
- **Right-click the tray icon** for a menu with **Open ACOMS Launcher**, the
  current version, **Check for updates**, and **Quit**.
- Closing every window leaves the app running quietly in the tray — use the
  tray menu's **Quit** to close it properly.
- Tip: drag the ACOMS icon onto the always-visible part of the tray so it's
  never hidden behind the "^".

---

## Troubleshooting

- **`npm: command not found`** — Node.js isn't installed (or Terminal was open
  before you installed it). Install Node.js from <https://nodejs.org>, then
  close and reopen Terminal.
- **A portal shows a blank/error page** — check its `url` in `portals.json`,
  and make sure you have internet access. These are live web apps.
- **The picker doesn't reappear when I click the Dock icon** (Mac) — make sure
  the app is actually still running (its Dock icon should be there). Clicking
  it brings the picker back.
- **I can't find the launcher on Windows** — look in the system tray (next to
  the clock; click the "^" arrow to reveal hidden icons). Click the ACOMS icon
  to summon the picker. If it's not there at all, the app has been quit — open
  it again from the Desktop shortcut or Start menu.
- **`'npm' is not recognized` (Windows)** — Node.js isn't installed, or the
  Command Prompt was open before you installed it. Install Node.js from
  <https://nodejs.org>, then close and reopen the Command Prompt.
