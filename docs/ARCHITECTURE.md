# How it works — tmux-webhub

Scope: `server.js` (the daemon) and the browser client under `public/`
(`index.html`, `app.js`, `town.js`, `vendor/`). This is the "under the hood"
detail; the feature overview is in the top-level [README.md](../README.md), the
full feature list in [FEATURES.md](../FEATURES.md).

## The pieces

- One Node daemon (`server.js`, CommonJS, Node ≥ 20, deps: `node-pty`, `ws`).
- A browser client (xterm.js + a small amount of vanilla JS), served as static
  files from `public/`. Vendored libs (`xterm.js`, `qrcode-generator`) live in
  `public/vendor/` — no build step, no CDN.
- `pitux` is a thin bash helper that starts/attaches tmux sessions the daemon
  will discover.
- A REST API (`/api/*`) for programmatic session and host management (create,
  kill, resize, send keys) — see [API.md](API.md).

## Attaching: browser ⇄ tmux

- Attaching from the web is exactly `tmux attach`. The daemon spawns an
  interactive attach through `node-pty`:
  - local → `tmux attach-session -t <name>`
  - remote → `ssh -tt <user@host> 'tmux attach-session -t <name>'`
- The pty is allocated with `name: xterm-256color`. Terminal output travels back
  to the browser as **UTF-8 text frames** over a WebSocket: `node-pty` decodes
  the pty bytes to strings before they reach the socket. Output with invalid
  UTF-8 (rare — e.g. a raw binary dump) is therefore mangled; the documented
  upgrade path is base64-encoding frames server-side and decoding in the client
  (a small, symmetric change in `server.js` and `public/index.html`).
- The session is never killed by closing the tab — `ws.on('close')` just kills
  the pty bridge; the tmux session keeps running.

## Listing sessions: the poller

- A single POSIX `sh` script (`LIST_SH`) runs `tmux list-sessions` once per poll
  and prints one tab-separated row per session — name, attached, cwd
  (`pane_current_path`, the live foreground cwd), `window_activity`, pane
  command — plus a trailing `__NOW__` line carrying the **host's own clock**
  (`date +%s`), so activity age is measured against the remote time, not the
  daemon's.
- **tmux windows** (config `windows`, default on) ride along in the same poll:
  one `tmux list-windows -a` per host — a single fork for *every* session on
  that host, not one per session — whose rows are prefixed `__WIN__` so the
  parser can tell them apart from session rows. They land as an additive
  `windows: [{ i, name, active }]` per session. `"windows": false` drops both
  the fork and the field, so the payload stays byte-identical to the pre-windows
  version. The script takes the flag as `$2` (it changes what the script does,
  hence restart-scoped).
- **One refresh per `POLL_MS` for all clients**, in-flight deduped
  (`hostsInflight`). The work scales with the host count, not the client count.
  `GET /api/sessions` just serves the cache.
- The poller only runs while someone is looking: a live WS connection, or a
  `/api/sessions` GET within `CLIENT_IDLE_MS`. With zero clients the interval
  skips the per-host `sh`/`ssh` work entirely.
- Only **stale** hosts are re-poled; fresh entries are reused. A host that is
  unreachable is marked `offline` but its last-known sessions are still served,
  and they reappear when it comes back.
- Per-host connection state: **ok**, **slow** (>2 s to answer), or **offline**,
  decided by the command's exit status and stderr phrases (a host with tmux but
  no sessions is `ok` + empty, not `offline`).

## SSH: key auth only, connections pooled

Remote hosts are reached over `ssh` **using the identity of the user running the
daemon** — their SSH keys or an SSH agent — with **key auth only**
(`BatchMode=yes`, so there are never password/passphrase prompts). Make sure
`~/.ssh/known_hosts` has each host key (BatchMode refuses prompts). Options:

- `ControlMaster=auto` + `ControlPersist=60` — reuse **one** authenticated ssh
  connection per host (a cold connect ~100 ms drops to ~5 ms warm); the master
  stays up 60 s after the last command so the ~5 s poller never re-auths. The
  `ControlPath` is a short MD5 hash of the target to stay under the ~108-char
  Unix-socket path limit.
- `ConnectTimeout` is 2 s for the poller (a dead host never holds it up) and 5 s
  for an attach; `ServerAliveInterval/CountMax` detect a dead host so the pty
  exits.
- A stale crash-leftover master socket makes ssh fail with "Control socket
  connect …"; the daemon unlinks it and retries once.

## Backpressure & bounds

- Terminal output flow-controls the pty: when the client's socket buffer
  (`ws.bufferedAmount`) exceeds `WS_PAUSE_BYTES` (8 MB) the pty is paused; it
  resumes once the buffer drains under `WS_RESUME_BYTES` (2 MB). Hysteresis
  avoids flapping at a single threshold. The already-sent frame is never lost.
- Client input and the pre-attach message queue are both bounded (1000 items); a
  stalled client can't grow them without limit. Session names, commands, paths,
  and terminal sizes are all clamped/validated.

## Network usage readout

- When `netDisplay` is on, one byte hook is attached per socket (a `WeakSet`
  guard handles the TLS `secureConnection`/`connection` pair on the same socket;
  the WS upgrade reuses the socket, so terminal traffic is counted for free).
- Rates are a rolling 5 s average (matching the poll cadence), maintained
  incrementally; totals are since server start. When `netDisplay` is off the
  hooks and timer aren't attached at all — nothing is counted.

## pi / pi-bolt activity

For most programs the ⚡ indicator follows tmux `window_activity` (active while
it produces output, idle 10 s after the last output). For `pi`/`pi-bolt` panes
it reads the **last entry of the pane's newest pi session file**
(`~/.pi/agent/sessions/<cwd-hash>/*.jsonl`): a user message or a `toolCall`
means work is in flight; a final assistant message means pi is waiting for input.
While the window is stale the poll script skips the file read (an append always
coincides with window output) and emits a `__CACHED__` sentinel, so Node reuses
the cached entry with zero file I/O. Missing/unreadable file → window-activity
fallback.

## Config hot-reload

`config.json` is stat-gated: the daemon re-parses only when the file's mtime
(nanosecond-precision) changes, so per-request cost is ~0 and edits are live
(picked up on the next poll). Writes are atomic (temp file + rename, `0600`).
Host-list changes invalidate the poll cache; the `token` is hot-reloaded the
same way (a change takes effect on the next request). The remaining server
settings (`port`, `tls`, `cert`, `key`, `pollMs`, `netDisplay`, `twoFA`) are
read at startup and need a restart. See [CONFIG.md](CONFIG.md).

## Client architecture

Plain browser scripts, no build step (see [The pieces](#the-pieces)):

| File | Role |
|---|---|
| `public/index.html` | The whole UI in one file: markup, CSS (custom-property themes), login gate |
| `public/app.js` | Application logic: poll loop, tabs, terminals, views, modals, key palette |
| `public/town.js` | The **Space** view (internally still named "town" — see below) |
| `public/vendor/town-art.js` | herdr-world's town art (MIT) — defines `window.HerdrTownArt` |
| `public/vendor/space-art.js` | Space theme: selectively overrides `HerdrTownArt` + crew mode (`window.WhCrew`) |
| `public/vendor/xterm/` | xterm.js + addons (fit, web-links, search) |
| `public/login.html` / `login.js` | Standalone login page (token / 2FA) |

**Naming: "town" is the internal name of the "Space" view.** The Space view —
the default main page, switched with the **List**/**Space** toggle — is
implemented in `town.js` as `class TownView`, because it renders herdr-world's
*town*: one building per host, one room per host, one desk per session. All
the code-side names use `town` (CSS `body.view-town`, `#town-view-toggle`,
`pc.view === 'town'`, the `townView` variable); the user-facing label is
"Space". In Space view the terminal lives in a floating, draggable/resizable
window over the town canvas.

### app.js

- **Poll loop & session state.** `refresh()` GETs `/api/sessions` every
  `pollMs` (in-flight deduped) and diffs the result against the previous
  snapshot. The diff drives everything: the chip list, `townView.update()`,
  the needs-you badge, and toasts for new/gone sessions.
- **Listing status.** The panel is re-listed on every poll and, because the
  server answers from its cache, that is normally a few milliseconds of
  invisible work. When it is not, the header says so in `#scan` (List view
  only): `⟳ listing…` once a request has been in flight for 250 ms (then
  `listing… 4s`), and `⟳ contacting hosts…` while the last answer was a
  `polling: true` placeholder — the server's first poll is still contacting
  hosts, so the list on screen is incomplete. The 250 ms delay is what keeps a
  fast poll from strobing the label every 5 s; a slow host is not the cause
  (its refresh runs in the server's background), a degraded link is. An empty
  panel is explained too (`renderHostsEmpty()`): `listing hosts and tmux
  sessions…` while the first poll runs or the server is unreachable, else
  `no host in config.json`. A host that is merely down keeps its group with an
  offline badge, so it never reaches that placeholder.
- **Tab model.** `tabs` is an array of tab objects `{ key: 'host:name', host,
  name, term, ws, … }`, indexed by `activeTab`. Tabs are a progressive
  enhancement (off by default, `pc.tabs` in localStorage): each tab owns its
  own xterm instance and WS connection; switching swaps the terminal's DOM
  node, and closing a tab kills only the pty bridge (the tmux session
  survives).
- **needs-you.** `needsYou` is a `Set` of `'host:name'` keys recomputed on every
  poll from the session **state**, not from activity transitions: a session that
  is idle now (no output within the activity window, or `piActive()` false) and
  that you have not looked at is flagged. State-based so the badge and the scene
  agree — a session that was already idle when the page loaded is flagged too,
  which is what a minion standing still in Space view means (the old
  transition-based derive only counted active→settled *observed while the page
  was open*, so three idle minions could display "🔔 1"). Looking at a session
  acknowledges it (`markSeen()`: attach, or any terminal open on it — `active`,
  a `tabs` entry, or the split pane) and clears the flag; `needsYouArmed`
  records "we have seen it idle *after* that acknowledgement", which is what
  lets real output re-arm it while keeping the attach repaint (tmux repaints the
  whole pane, which reads as activity for one window) from re-flagging the
  session you just opened. Marks of a host that is offline/slow are kept, so a
  blip does not turn every idle session on it back into "needs you". The badge
  toggles a list filter; from Space view it switches to List with the filter on.
  It is a header button in List view and `placeNeedsYou()` moves it into the
  map-control column in Space view — the floating header's top-left corner is
  where the Orbital Sessions manifest (the drawn host/session list) is painted,
  and on narrower windows the badge covered its first rows.
- **Notifications.** The 🔔 needs the tab on screen, so `notifyNewNeeds()` diffs
  the `needsYou` set against the previous poll and fires a `Notification` per
  *new* member while `document.hidden` — capped at 3 per poll and one per minute
  per session, with `tag: 'wh-<key>'` so repeats collapse in the tray instead of
  stacking. Opt-in only (`pc.notify`): the permission prompt needs a user
  gesture, and a dashboard that notifies uninvited is worse than none. While it
  is on, the poll loop deliberately keeps running in a background tab (at
  `NOTIFY_BG_POLL_MS`, 15 s) — otherwise nothing would ever be detected to
  notify about. `visibilitychange` still detaches the terminal on hide (the
  server polls all hosts while any WS is live; a pty nobody is watching is pure
  waste), it just no longer stops the poll.
- **Peek / kill.** The chip's 👁 calls `GET …/capture` (`tmux capture-pane -S -N`,
  read-only, no client attached) into a `<pre>` and never touches the pane's
  geometry; the ✕ calls the existing `DELETE` behind a confirm that lists the
  other clients attached to that session.
- **Window strip.** `renderWinBar()` draws one button per `windows[]` entry above
  the terminal (only when there is more than one — a single-window session keeps
  the header it always had), keyed off `currentConn()` so it follows a tab
  switch, a split pane or a detach, and signature-guarded so a poll only touches
  the DOM when the window list actually changed. Switching is
  `POST …/select-window`: no reconnect, the attached client follows tmux's active
  window.
- **bootReveal.** After creating a session from the +New modal, the terminal
  window stays hidden until the new session appears in a poll *and* the
  terminal has rendered content; an 8 s timeout reveals it anyway, so a slow
  tmux start never flashes an empty terminal.
- **Split view.** A second xterm instance (`splitTerm` + its own fit addon)
  attaches to another session side by side with the main one (`attachSplit()`);
  each pane has its own WS/pty bridge and closes independently.
- **Key palette (⌨).** A floating, draggable/resizable panel (geometry in
  localStorage) that sends keys via `tmux send-keys` server-side — for keys
  the on-screen keyboard can't produce. Two pages (special keys / full
  QWERTY); a modifier held for 2 s locks, so combos (C-c, M-x, S-a) can be
  tapped. It types into the *attached* terminal, so the ⌨ (header toolbar and
  the Space view's map control) dims and names the reason until a session is
  attached — a forwarded click that lands on the disabled `#btn-keys` used to
  vanish silently.
- **Themes.** `index.html` carries the CSS custom properties per theme; the
  per-theme xterm palettes live in `app.js` (single source of truth for both
  the main and split terminals). Space view forces the dark terminal skin.

### town.js — the Space view

`class TownView` owns the canvas and a `requestAnimationFrame` loop.

- **Build & bake.** `update(hosts, activeKey)` rebuilds the scene when the
  host spec changes: `buildTown()` lays out one building per host (via
  `TA.layoutTown`), and the static layers (ground, landscape, interiors,
  facades, roofs) are baked once to offscreen canvases — with a 16 Mpx memory
  budget per layer, so HiDPI 2× bakes fall back to 1× when it is exceeded. The
  per-frame dynamic layer draws seated agents, desks, monitors and glows under
  a light glass roof, so people at the desks stay visible at every zoom.
- **Camera.** `cam {x, y, z}` with wheel/pinch zoom (0.35–8×) and drag pan;
  clicking a building or desk sets a `target` the camera eases toward.
- **Animation state.**
  - *Naps*: idle agents leave their desk for the sofa — a per-agent state
    machine (`to-front → checking → to-activity → activity → to-desk`) with
    A* walks (`TA.TownNavigation`). During `activity` they nap, scratch, or
    get up to mischief (a per-agent antic schedule; pairs occasionally square
    off for a cartoon brawl).
  - *Bus*: a shuttle runs the road loop (`setupBus()`/`updateBus()`); agents
    whose activity is the bus board at the nearest stop and ride (hidden while
    aboard).
  - *Repair crew*: a two-person crew cycles between the ships in the post yard
    (`waiting-arrival → repairing → returning → waiting-departure`), welding
    hulls on a timed cycle.
  - *Guards*: one station security guard per office entrance (drawn by the
    space-art `townCharacter` override); the visors blink on each successful
    poll.
- **Host visibility.** One switch for both views. `TownView.setHostVisible()`
  is the single writer of `hiddenHosts` and of the `pc.hiddenHosts` key: the
  ORBITAL SESSIONS eye and the List view's header 👁 popup (its twin — List had
  no way to quiet a host short of editing config.json) both go through it, so
  the two views can never disagree. Visual only: polling, sessions and the
  manifest are untouched. In List view the filter is one more `display` clause
  on the host group in `renderChips()`, alongside the 🔔 needs-you filter, and
  hiding every host leaves a "👁 shows them again" hint instead of a blank box.
  While the map is stopped (List view) the toggle skips the rebuild and nulls
  `specSig`/`hostSig`, so the next `update()` rebuilds and re-centres with the
  new set — the same end state as the running path, with no work on a hidden view.
- **Network panel.** `setNetData()` feeds the Space-view network readout from
  the poll (same data as the header readout).

### space-art.js — the Space theme

`vendor/town-art.js` (herdr-world, MIT) defines `window.HerdrTownArt`: the
layout, sprites and paint functions for the town. `space-art.js` loads after
it and reassigns `window.HerdrTownArt = Object.assign({}, original, { … })` —
a *selective* override that swaps the town's look for a sci-fi space station
(tactical consoles, command chairs, starfield ground, station interiors,
stormtrooper guards) while keeping herdr-world's layout and navigation code.
It also defines **crew mode** (`window.WhCrew`, ⚙ → Crew): `'minions'`
(default), `'evil'` or `'astronauts'` — read live by the `townCharacter`
override on every frame (its cache is keyed by the mode), so switching applies
without a scene rebuild. `town.js` only ever talks to `window.HerdrTownArt`,
so it doesn't know which art is in effect; if the art bundle is missing,
`town.js` bails out early and the app falls back to List view only.
