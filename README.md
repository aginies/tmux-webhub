# tmux-webhub

Web dashboard for **tmux** sessions on one or more hosts. The default view is
an interactive **space station** — one starship per host, one desk per session:
click a desk to attach, type, resize — the session keeps running in tmux when
you detach. A plain **list** view is one click away. New sessions run whatever
`cmd` is set to (default `pi`); existing ones attach to whatever is already
running in them — pi, bash, a build, anything.

![tmux-webhub demo](demo.gif)

![tmux-webhub main dashboard](images/main.png)

- **Space station view (default)** — every host is a starship office and every
  session a desk with a live holographic projection of its output. Click the
  projection to attach, the astronaut to rename, a building to zoom in;
  wheel/pinch to zoom, drag to pan. Imperial guards stand at the entrances and
  blink their visors on each poll, an EVA repair crew shuttles in to patch hulls, idle agents
  take breaks, and a host that goes offline retracts its office canopy.
- **Two-factor + token auth** — TLS by default; one access token gates the
  page, the API and the WebSocket; optional TOTP two-factor (scan a QR at first
  login) — from then on every login needs token + code, and wrong attempts are
  rate-limited.
- **Use it from a smartphone** — mobile layout, an on-screen virtual keyboard
  (special keys + full QWERTY page, Shift/Ctrl/Alt with hold-to-lock) sent
  through `tmux send-keys`, Esc / PgUp / PgDn buttons, two-finger scrollback.
  No hardware keyboard needed.
- **Add/remove hosts in the browser** — ⚙ → *Hosts*: "+ Add host", edit name /
  `ssh` / `cmd`, toggle a host on/off, reorder, ✕ to remove. Local hosts and
  remote ones over SSH (e.g. `aginies@192.168.1.50`) sit in one view; the list
  is live-reloaded — no restart.
- **Sessions appear by themselves** — every host is polled (default 5 s) and
  its tmux sessions show up grouped by host with a live activity indicator; a
  session started on any host appears on its own, nothing to sync.
- **The list says what it is doing** — `⟳ listing…` next to the session list
  while a poll is still waiting (plus the elapsed seconds once it drags), and
  `⟳ contacting hosts…` while the server is still on its first pass. An empty
  panel never stays silent: *listing hosts and tmux sessions…*, *server
  unreachable — retrying…* or *no host in config.json*.
- **Pick the network interface easily** — the bind field in ⚙ suggests
  `0.0.0.0` plus every real address of the server, so choosing the right
  interface is a click, not an `ip addr` hunt.
- **Attach any session** — click a session in the list and you're in. Type,
  resize, scroll the scrollback — it's a full terminal. Close the tab and the
  session keeps running in tmux.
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
  the tab back and attaches that session. Permissions need a user gesture, so it is
  opt-in and never prompts on load. While it is on, the poll keeps running in a
  background tab (at 15 s instead of 5 s) — that is what makes the notification
  possible.
- **Peek without attaching** — the 👁 on a session chip opens its scrollback
  read-only (`tmux capture-pane`, 100 lines, **Refresh** / last-line toggle).
  Attaching is a real `tmux attach-session`, which resizes the pane and forces a
  TUI repaint, so peeking is the way to look at an agent you do not want to
  disturb.
- **Kill a session** — the ✕ on a chip asks first and names the other clients
  currently attached (`tmux attach` from another machine, another browser tab) so
  you know who you are hanging up on.
- **tmux windows** — a session with more than one window gets a strip above the
  terminal: one tab per window (`1:tmux 2:build …`), current one highlighted, click
  to switch — no more typing `C-b n` blind. The **＋** in the terminal header adds a
  window. Switching follows tmux itself, so an already-attached client just
  repaints onto the chosen window. Turn the whole thing off with `"windows": false`
  in `config.json` (the field then disappears from `/api/sessions` too).
- **Network readout** — the header shows live bandwidth usage (5 s average), or
  is off entirely.

## Space view (default)

The main page is an interactive space station — the art is herdr-world's town,
re-skinned (MIT, see [LICENSES/herdr-world-MIT.txt](LICENSES/herdr-world-MIT.txt)).
One starship office per host, one desk per tmux session, laid out in rows that
fill the viewport. The **List** button in the header switches to the plain
session list; both show the same live data.

- **Attach** — click a desk's holographic projection (the session's live
  output) and a floating terminal opens on it. Type, resize, scroll the
  scrollback — it's a full terminal. Close the window and the session keeps
  running in tmux.
- **Rename** — click the crew member seated at a desk (astronaut or minion,
  per ⚙ → *Crew*) to rename that session (tmux `rename-session`).
- **Hide offices** — each 📦 *Orbital Sessions* manifest row carries an eye +
  slide switch that shows/hides that host's starship office on the map. Purely
  visual: polling and sessions keep running, the row stays (dimmed) and its
  session pills stay clickable — the choice persists in `localStorage`.
- **Hide hosts from the list** — the header's 👁 button opens the host list with
  the same eye per host, so a quiet or noisy host can be taken out of the List
  view too (no config.json edit needed). It is the *same* switch as the manifest
  eye — hide a host in either view and both agree. Hidden is a view filter only:
  the host stays enabled, polling continues and its sessions stay attachable
  from Space view; **Show all** brings them back.
- **Navigate** — click a building to zoom into it, wheel or pinch to zoom, drag
  to pan. The **+ / − / All** controls zoom about the view and fit the whole
  fleet.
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
  blink their visors three times on every poll (gold ↔ cyan, then back to
  gold); an EVA repair crew
  arrives by shuttle and welds patches onto a hull; idle agents leave their
  desks to nap, drink, eat, or play ping-pong in the lounge — spots are spread
  out so nobody stands on anyone, and once the lounge is full the extra idle
  crew just stay at their desks; a killed session walks out to
  the shuttle and departs. When a host goes offline its office canopy retracts
  and it redeploys on reconnect. Distant starship traffic (Falcon, X-Wing,
  Enterprise) crosses the sky.

The scene honours `prefers-reduced-motion` — it stills when the OS asks for it.

## Install

**Prereqs:** `node` ≥ 20, `tmux`, and `openssl` for the self-signed TLS cert.
On **Linux** `node-pty` is compiled from source (upstream ships prebuilt binaries
for macOS and Windows only), so the install also needs a toolchain: `python3`,
`make`, a C++ compiler and your node's headers — Debian/Ubuntu
`sudo apt install build-essential python3`, openSUSE
`sudo zypper in gcc-c++ make python3 nodejs-devel`.

### Quick install (one command)

```sh
curl -fsSL https://raw.githubusercontent.com/aginies/tmux-webhub/master/install.sh | sh
```

It checks the prerequisites, installs the npm package (falling back to
`~/.npm-global` when the global prefix is not writable, instead of telling you
to sudo the whole script) and runs `tmux-webhub setup`, which:

- creates `~/.tmux-webhub/config.json` with a generated token, the cert/key paths
  pinned there and a `localhost` host (this machine) already in the list — add
  remote hosts in ⚙ → *Hosts* (hot-reloaded) or in the file;
- writes a correct systemd **user** unit for *this* install and enables it
  (linger optional — needed to keep running after logout);
- prints the URL and the token.

Then open the URL it printed. Prefer to read a script before it runs as you?

```sh
curl -fsSL https://raw.githubusercontent.com/aginies/tmux-webhub/master/install.sh -o install.sh
less install.sh && sh install.sh
```

And the same thing with no script at all, if you already have node + npm:

```sh
npm install -g tmux-webhub && tmux-webhub setup
```

`install.sh` ([in this repo](install.sh)) also accepts `--version <v>`,
`--prefix <dir>`, `--no-setup`, `--yes` (non-interactive), `--no-systemd`,
`--dry-run` and `--uninstall`.

> **`tmux-webhub setup` on its own** (installed from a tarball or a git
> checkout, or re-running it later): it creates `~/.tmux-webhub/config.json`
> (generated token, cert paths pinned there), writes the systemd **user** unit
> pointing at your install, enables it (+ optional linger), and prints the URL +
> token. Re-run it any time to regenerate the unit (`--dry-run` previews,
> `--yes` is non-interactive); on an existing install it **migrates** your
> current config (token/hosts/2FA/cert) rather than resetting it. The numbered
> steps below are the manual equivalent.

### 1. Install the server

```sh
npm install -g tmux-webhub
```

Or from a git checkout:

```sh
git clone https://github.com/aginies/tmux-webhub && cd tmux-webhub
npm install   # compiles node-pty (native; Linux needs python3 + make + a C++ compiler, see the prereqs)
```

This installs the `tmux-webhub` server command and the `pitux` helper.

### 2. Create a config file

The server looks for `config.json` in `$PC_CONFIG_FILE` if set, else in the
**directory you start it in**, else next to `server.js` in the install. So with a
global install, keep the config in its own directory and start it from there:

```sh
mkdir -p ~/.tmux-webhub && cd ~/.tmux-webhub
cp "$(npm root -g)/tmux-webhub/config.example.json" ./config.json
# then edit: set a token, add your hosts
```

Relative `cert` / `key` paths resolve against the config file's directory, so the
self-signed cert lands in `~/.tmux-webhub/.certs/` (in a git checkout it stays
next to `server.js`, unchanged).

### 3. Configure

At minimum, set a **token** (the access password) and list your **hosts**.
Every field is documented in [docs/CONFIG.md](docs/CONFIG.md); a quick example:

```json
{
  "port": 8787,
  "token": "paste-an-openssl-rand-hex-32-here",
  "tls": true,
  "hosts": [
    { "name": "localhost" },
    { "name": "station2", "ssh": "aginies@192.168.1.50" }
  ]
}
```

- A host with no `ssh` runs commands **locally**. A host with `ssh` reaches
  **remote** machines over SSH, using the daemon user's SSH identity (their keys
  or agent), key auth only — so make sure `~/.ssh/known_hosts` has each host
  key.
- `cmd` is the command started in new sessions (default `pi`); set `PI_CMD` or a
  per-host `cmd` to anything else (`pi-bolt`, `htop`, `bash`).

### 4. Run it

```sh
tmux-webhub        # from the config directory; or: PC_CONFIG_FILE=~/.tmux-webhub/config.json tmux-webhub
```

On first start a self-signed TLS cert is generated in `.certs/` inside the config
directory; the browser shows a one-time "insecure connection" interstitial —
accept it.

Then open **https://<host>:8787** in a browser and enter the token from
`config.json`. The cookie keeps you logged in for 30 days; ⚙ → *Log out* to sign
out (with 2FA enrolled, that also deletes the session server-side).

**Two-factor (TOTP).** Set `"twoFA": "required"` (or `"optional"`) in
`config.json` and restart. The first login enrolls it: scan the QR code with any
authenticator app (or type the base32 secret), confirm with a 6-digit code. From
then on every login needs **token + code**, and the raw token alone no longer
grants access anywhere (page, API, WebSocket). Wrong codes share the token rate
limit. Disable it from ⚙ → *two-factor* with a fresh code (the phone must be in
hand); if the phone is lost, delete the `totp` key in `config.json`. The full
model — TLS, cookies, CSRF, rate limiting — is in
[docs/SECURITY.md](docs/SECURITY.md).

![2FA QR code enrollment](images/2fa_qr.png)

## Create a session

- **Web:** **"+New"** → pick host, tmux name, working directory (it
  autocompletes: click a subdirectory to descend, `.` for dot-dirs, empty = the
  host's home). For the command, tap an icon chip — **pi · pi-bolt · gemini ·
  bash · claude** — or type any command yourself; leaving it blank starts the
  host's `cmd` (default `pi`). The chip list is `cmdPresets` in `config.json`
  (label + command + icon, live-reloaded) — see
  [docs/CONFIG.md](docs/CONFIG.md#quick-command-presets).
- **Terminal (local):** `pitux new <name> [cwd]` starts a detached session and
  attaches, `pitux <name>` attaches to an existing one, `pitux ls` lists.
  Session names start with a letter/digit and contain only letters, digits,
  `.` `_` `-`.

## Use from a smartphone

Everything works on a phone, no hardware keyboard needed:

- **Virtual keyboard (⌨)** — the ⌨ button opens a draggable, resizable
  on-screen panel. *special* page: Tab, Enter, Ctrl+C, Alt+↑, arrows,
  PgUp/PgDn, …; *abc* page: Esc, F1–F10, digits, full QWERTY, and Shift /
  Ctrl / Alt — hold a modifier 2 s to lock it, tap it again to unlock. Every key
  goes out through `tmux send-keys`, exactly like a keystroke on the host.

  ![Virtual keyboard - special keys](images/keyboard1.png)
  ![Virtual keyboard - QWERTY](images/keyboard2.png)
- **⎋ / Pg↑ / Pg↓** — Esc, PageUp and PageDown buttons in the header, covering
  the desktop keyboard's jobs: quit a TUI, scroll the scrollback.
- **Two-finger scroll** — drag with two fingers to scroll the scrollback; one
  finger is reserved for typing.
- Touch targets are sized for fingers, inputs don't trigger iOS auto-zoom, and
  modals open as bottom sheets above the phone's own keyboard.

## Stop / restart / daemonize

- **Stop:** `Ctrl+C`, or `pkill -f 'node server.js'`.
- **Restart** with new server settings: stop, edit `config.json` (or the ⚙
  editor), start again.
- **Keep it alive** without a terminal — the easy way is the wizard, which
  writes a correct unit (right `ExecStart`/`WorkingDirectory` for your install)
  and enables it:
  ```sh
  tmux-webhub setup
  ```
  Or a plain background process:
  ```sh
  setsid nohup node server.js >> tmux-webhub.log 2>&1 &
  ```
  Or a systemd **user** unit by hand (the repo ships `deploy/tmux-webhub.service`):
  ```sh
  mkdir -p ~/.config/systemd/user
  cp deploy/tmux-webhub.service ~/.config/systemd/user/
  $EDITOR ~/.config/systemd/user/tmux-webhub.service   # set WorkingDirectory
  systemctl --user daemon-reload
  systemctl --user enable --now tmux-webhub
  loginctl enable-linger $USER    # start at boot, survive logout
  journalctl --user -u tmux-webhub -f   # logs
  ```

## Debugging

The server logs to stderr (the systemd journal picks it up). Default level is
`info` — logins, host add/remove/toggle, offline/online transitions, attach
failures and crashes. `debug` adds every ssh/local command (with duration and
exit status), per-host poll results, and an HTTP/WS access line.

```sh
journalctl --user -u tmux-webhub -f                # follow the log
PC_LOG_LEVEL=debug systemctl --user restart tmux-webhub   # verbose, via unit
PC_LOG_LEVEL=debug node server.js                  # verbose, foreground
node server.js --debug                             # same, as a flag
```

Log level precedence: `PC_LOG_LEVEL` env > `"logLevel"` in `config.json`
(`debug`/`info`/`warn`/`error`) > `--debug` flag > `info`. A restart is needed
for a level change (the config editor's restart note applies).

What to look for when something misbehaves:

- **host shows offline** — `[poll] host offline` / `[ssh] cmd failed` carry the
  actual ssh/tmux error (auth failure, timeout, "no server running").
- **attach fails** — `[ws] attach failed: no such tmux session` includes the
  stderr the client never sees (e.g. `Permission denied`, a dead ControlMaster).
- **phone / pitux can't connect** — every rejected WebSocket close is logged
  (`unauthorized`, `cross-origin`, `rate limited`, `unknown host`) with the IP.
- **500s / crashes** — `[http] unhandled error` and `[process] uncaught
  exception` log the full stack.

Secrets are never logged: token / TOTP / cookie values are masked, and the WS
`?token=` query string is deliberately kept out of the log lines.

**From the browser / phone** — `GET /api/debug` (authed) shows what the server
sees right now: version, uptime, log level, WS client count, and per-host
`state` / `lastPollAt` / `lastError` / session count — no shell on the box
needed to see why a host is offline or a poll is stale:

```sh
curl -k -b 'pc_token=…' https://host:8787/api/debug | jq
```

**File log** — set `"logFile"` in `config.json` (e.g. `"logFile":
"tmux-webhub.log"`, relative to the install dir) to also append JSON lines to a
file, size-rotated 5 MB × 3. Off by default; the journal is the primary sink.

## Uninstall

```sh
tmux-webhub uninstall
```

Stops + disables + removes the systemd user unit, offers to disable linger, runs
`npm uninstall -g tmux-webhub` (npm installs only), and removes the config dir
`~/.tmux-webhub`. The config-dir removal is **prompted** — it deletes the access
token, the TOTP 2FA secret (enrollment is wiped) and the TLS cert (regenerated on
next run). `--yes` is non-interactive; `--keep-config` keeps the config dir. For a
git checkout it prints the `rm -rf <checkout>` for you to run — it never deletes
a repo on its own.

By hand:

```sh
systemctl --user disable --now tmux-webhub
rm ~/.config/systemd/user/tmux-webhub.service
systemctl --user daemon-reload
loginctl disable-linger $USER        # optional — other user services may rely on it
npm uninstall -g tmux-webhub         # npm installs only
rm -rf ~/.tmux-webhub                # token + 2FA secret + TLS cert
```

## Config editor

The ⚙ button opens a modal to edit `config.json` in the browser. The write is
atomic and JSON-validated, so a broken file can never be saved.

![Config editor](images/settings.png)

- **Hosts** — "+ Add host" appends a row; each row has `name`, `ssh`
  (`user@host[:port]`, empty = local), `cmd`, and an on/off switch; ↑/↓ reorder, ✕
  removes. The host list is **live-reloaded** — a new host starts being polled
  immediately, no restart.
- **Bind address** — the `host` field offers `0.0.0.0` plus every real address
  of the server (fetched live from it), so picking the right network interface
  is a click.
- **Token** — always masked; typing a new value replaces it.
- **Two-factor** — shows the enrollment state; disable with a fresh 6-digit
  code.
- **Theme** — Space (default), classic dark, light, or high contrast. Browser
  only (stored in `localStorage`), applies to the terminal palette and the scene
  skin.
- **Crew** — who mans the Space view: **Minions** (default — Kevin, Stuart,
  Bob & Otto, each with its own height, eye count and hair, assigned per
  session), **Evil minions** (the diabolic purple variant) or **Astronauts**.
  Minions are drawn at 2× resolution with a bold outline, metal goggle rims,
  stitching and rosy cheeks so they read crisply at any zoom.
  Browser only, applies live; the imperial guards stay on duty either way.
  Idle minions goof off: they fart, burp, giggle, slip on banana peels, dance,
  and occasionally pick a fight with another minion (cartoon dust-cloud brawl,
  POW! and all). Astronauts just rest.
- **Log out** — ends this browser's session (with 2FA: deleted server-side).

The host list, per-host `cmd` and the `token` apply immediately (the token is
hot-reloaded); server settings (`port`, `tls`, `cert`, `key`, `pollMs`,
`netDisplay`, `windows`, `twoFA`, `logLevel`, `logFile`) need a restart.

## Environment variables

Override the config file for deployment-time settings:

| var | meaning |
|---|---|
| `PC_PORT` | listen port |
| `PC_HOST` | bind address |
| `PC_TOKEN` | access token (empty = auth disabled, dev mode) |
| `PC_TLS` | only the literal value `false` disables TLS (anything else = https) |
| `PC_LOG_LEVEL` | log level: `debug`, `info` (default), `warn`, `error` |
| `PI_CMD` | legacy alias of the config `cmd` — command started in new sessions (default `pi`); the config `cmd` takes precedence; the same value is exposed as the `pi` field in `/api/sessions` |
| `PC_CONFIG_FILE` | config file path (default `./config.json`) |

## Technical detail

The overview above is enough to run it. For how it works under the hood, the
full config reference, the REST API, and the security model, see the docs:

- **[docs/CONFIG.md](docs/CONFIG.md)** — every config field, env var, the
  `pitux` helper, and daemonizing.
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — how attaching, the
  session poller, SSH connection pooling, backpressure, the network readout, and
  pi activity work.
- **[docs/API.md](docs/API.md)** — the REST API for creating, killing, resizing,
  and sending keys to sessions, plus host management and auth.
- **[docs/SECURITY.md](docs/SECURITY.md)** — the full security model (TLS, token
  auth, TOTP two-factor, CSRF, rate limiting, session cookies).
