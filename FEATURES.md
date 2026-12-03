# Features — tmux-webhub

Everything the dashboard does, in detail. For installing and running it, see the
[README](README.md); for the config fields, the REST API and the security model,
see the [docs](README.md#technical-detail).

![tmux-webhub main dashboard](images/main.png)

## Sessions and hosts

- **Sessions appear by themselves** — every host is polled (default 5 s) and its
  tmux sessions show up grouped by host with a live activity indicator; a session
  started on any host appears on its own, nothing to sync.
- **Attach any session** — click a session in the list and you're in. Type,
  resize, scroll the scrollback — it's a full terminal. Close the tab and the
  session keeps running in tmux.
- **New sessions** run whatever `cmd` is set to (default `pi`); existing ones
  attach to whatever is already running in them — pi, bash, a build, anything.
  The command is picked from icon chips (**pi · pi-bolt · gemini · bash ·
  claude**, from `cmdPresets` in `config.json`) or typed by hand; the working
  directory autocompletes.
- **Add/remove hosts in the browser** — ⚙ → *Hosts*: "+ Add host", edit `name` /
  `ssh` / `cmd`, toggle a host on/off, reorder, ✕ to remove. Local hosts and
  remote ones over SSH (e.g. `aginies@192.168.1.50`) sit in one view; the list is
  live-reloaded — no restart.
- **Hide hosts from a view** — each 📦 *Orbital Sessions* manifest row carries an
  eye + slide switch that hides that host's starship office on the map; the
  header's 👁 does the same for the List view. It is the *same* switch in both
  views, persisted in `localStorage`. Hidden is a view filter only: the host stays
  enabled, polling continues and its sessions stay attachable from Space view;
  **Show all** brings them back.
- **Peek without attaching** — the 👁 on a session chip opens its scrollback
  read-only (`tmux capture-pane`, 100 lines, **Refresh** / last-line toggle).
  Attaching is a real `tmux attach-session`, which resizes the pane and forces a
  TUI repaint, so peeking is the way to look at an agent you do not want to
  disturb.
- **Kill a session** — the ✕ on a chip asks first and names the other clients
  currently attached (`tmux attach` from another machine, another browser tab) so
  you know who you are hanging up on.
- **tmux windows** — a session with more than one window gets a strip above the
  terminal: one tab per window (`1:tmux 2:build …`), current one highlighted,
  click to switch — no more typing `C-b n` blind. The **＋** in the terminal
  header adds a window. Switching follows tmux itself, so an already-attached
  client just repaints onto the chosen window. Turn the whole thing off with
  `"windows": false` in `config.json` (the field then disappears from
  `/api/sessions` too).
- **The list says what it is doing** — `⟳ listing…` next to the session list while
  a poll is still waiting (plus the elapsed seconds once it drags), and
  `⟳ contacting hosts…` while the server is still on its first pass. An empty
  panel never stays silent: *listing hosts and tmux sessions…*, *server
  unreachable — retrying…* or *no host in config.json*.
- **Network readout** — the header shows live bandwidth usage (5 s average), or is
  off entirely.

## What is running, and who waits for you

- **pi / pi-bolt activity** — the ⚡ says "doing something right now". For most
  programs it follows tmux output; for pi panes it reads pi's own state, so a
  settled pi is never shown as active just because its TUI redrew.
- **The 🔔 says who is waiting for you** — it counts the sessions that are idle
  and that you have not looked at, i.e. exactly the minions standing still in
  Space view (a session that was already idle when you opened the page counts
  too). Click it to filter the list to them; looking at one clears it, and it
  comes back when that agent goes to work and settles again.
- **Notifications when you are elsewhere (⚙, default off)** — the 🔔 cannot reach
  you in a background tab, so ⚙ → *Notify me when a session waits for input* asks
  for the browser permission and then fires a desktop/phone notification for each
  session that *just* settled (new arrivals only — a session that stays idle does
  not nag; at most 3 per poll and one per minute per session). Clicking one brings
  the tab back and attaches that session. Permissions need a user gesture, so it
  is opt-in and never prompts on load. While it is on, the poll keeps running in a
  background tab (at 15 s instead of 5 s) — that is what makes the notification
  possible.

## Space station view (default)

The main page is an interactive space station — the art is herdr-world's town,
re-skinned (MIT, see [LICENSES/herdr-world-MIT.txt](LICENSES/herdr-world-MIT.txt)).
One starship office per host, one desk per tmux session, laid out in rows that
fill the viewport. The **List** button in the header switches to the plain session
list; both show the same live data.

- **Attach** — click a desk's holographic projection (the session's live output)
  and a floating terminal opens on it. Type, resize, scroll the scrollback — it's
  a full terminal. Close the window and the session keeps running in tmux.
- **Rename** — click the crew member seated at a desk (astronaut or minion, per ⚙
  → *Crew*) to rename that session (tmux `rename-session`).
- **Hide offices** — each 📦 *Orbital Sessions* manifest row carries an eye +
  slide switch that shows/hides that host's starship office on the map (see
  *Hide hosts from a view* above).
- **Navigate** — click a building to zoom into it, wheel or pinch to zoom, drag to
  pan. The **+ / − / All** controls zoom about the view and fit the whole fleet.
- **Network traffic** — with *Network display* on (⚙, default), a freighter
  console in the same hull style as *Orbital Sessions* is drawn to the right of
  the Town Hall: ↓/↑ rates (5 s average), a 60 s sparkline (1 s samples) and
  totals since server start. It's canvas art in world space, so it keeps the
  town's aspect at every zoom and pans/zooms in lockstep with the hall. In List
  view the header keeps a plain `↓ …/s · ↑ …/s` readout.
- **Floating terminal** — drag the title bar to move it, the corner handle to
  resize, double-click the title bar (or **⛶**) for fullscreen. **⤢ Split**
  attaches a second session side by side in the same window.
- **It's alive** — imperial security guards stand at each office entrance and
  blink their visors three times on every poll (gold ↔ cyan, then back to gold);
  an EVA repair crew arrives by shuttle and welds patches onto a hull; idle agents
  leave their desks to nap, drink, eat, or play ping-pong in the lounge — spots
  are spread out so nobody stands on anyone, and once the lounge is full the extra
  idle crew just stay at their desks; a killed session walks out to the shuttle
  and departs. When a host goes offline its office canopy retracts and it
  redeploys on reconnect. Distant starship traffic (Falcon, X-Wing, Enterprise)
  crosses the sky.

The scene honours `prefers-reduced-motion` — it stills when the OS asks for it.

## Themes and crew

- **Theme** — Space (default), classic dark, light, or high contrast. Browser
  only (stored in `localStorage`), applies to the terminal palette and the scene
  skin.
- **Crew** — who mans the Space view: **Minions** (default — Kevin, Stuart, Bob &
  Otto, each with its own height, eye count and hair, assigned per session),
  **Evil minions** (the diabolic purple variant) or **Astronauts**. Minions are
  drawn at 2× resolution with a bold outline, metal goggle rims, stitching and
  rosy cheeks so they read crisply at any zoom. Browser only, applies live; the
  imperial guards stay on duty either way. Idle minions goof off: they fart, burp,
  giggle, slip on banana peels, dance, and occasionally pick a fight with another
  minion (cartoon dust-cloud brawl, POW! and all). Astronauts just rest.

## Use from a smartphone

Everything works on a phone, no hardware keyboard needed:

- **Virtual keyboard (⌨)** — the ⌨ button opens a draggable, resizable on-screen
  panel. *special* page: Tab, Enter, Ctrl+C, Alt+↑, arrows, PgUp/PgDn, …; *abc*
  page: Esc, F1–F10, digits, full QWERTY, and Shift / Ctrl / Alt — hold a modifier
  2 s to lock it, tap it again to unlock. Every key goes out through
  `tmux send-keys`, exactly like a keystroke on the host.

  ![Virtual keyboard - special keys](images/keyboard1.png)
  ![Virtual keyboard - QWERTY](images/keyboard2.png)
- **⎋ / Pg↑ / Pg↓** — Esc, PageUp and PageDown buttons in the header, covering the
  desktop keyboard's jobs: quit a TUI, scroll the scrollback.
- **Two-finger scroll** — drag with two fingers to scroll the scrollback; one
  finger is reserved for typing.
- Touch targets are sized for fingers, inputs don't trigger iOS auto-zoom, and
  modals open as bottom sheets above the phone's own keyboard.

## Security and access

- **Two-factor + token auth** — TLS by default; one access token gates the page,
  the API and the WebSocket; optional TOTP two-factor (scan a QR at first login) —
  from then on every login needs token + code, and wrong attempts are
  rate-limited.
- **Pick the network interface easily** — the bind field in ⚙ suggests `0.0.0.0`
  plus every real address of the server, so choosing the right interface is a
  click, not an `ip addr` hunt.

The full model — TLS, cookies, CSRF, rate limiting — is in
[docs/SECURITY.md](docs/SECURITY.md).
