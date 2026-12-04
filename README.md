# tmux-webhub

Web dashboard for **tmux** sessions on one or more hosts. The default view is
an interactive **space station** — one starship per host, one desk per session:
click a desk to attach, type, resize — the session keeps running in tmux when
you detach. A plain **list** view is one click away. New sessions run whatever
`cmd` is set to (default `pi`); existing ones attach to whatever is already
running in them — pi, bash, a build, anything.

![tmux-webhub demo](demo.gif)

![tmux-webhub main dashboard](images/main.png)

What you get, at a glance — full detail in **[FEATURES.md](FEATURES.md)**:

- **Space station view (default)** — every host a starship office, every session
  a desk with a live holographic projection of its output: click to attach, zoom
  and pan the map, while guards, an EVA repair crew and idle crew keep the
  station alive.
- **Full terminal in the browser** — attach any session, type, resize, scroll the
  scrollback, switch tmux windows, peek read-only, kill with a confirmation.
- **Hosts by themselves** — local and SSH hosts polled every few seconds, sessions
  grouped per host with a live activity indicator; add, edit, toggle, reorder and
  hide hosts in the browser, no restart.
- **Built for a phone** — mobile layout, virtual keyboard (special keys + QWERTY
  page), Esc / PgUp / PgDn, two-finger scrollback.
- **Knows who waits for you** — ⚡ activity for pi panes read from pi's own state,
  a 🔔 count of the idle sessions you have not looked at, and optional
  desktop/phone notifications when a session settles.
- **Locked down** — TLS by default, one token gates the page, the API and the
  WebSocket, optional TOTP two-factor, rate limiting.
- **Make it yours** — Space / dark / light / high-contrast themes, minions or
  astronauts as crew, live network readout.

## Install

**Prereqs:** `node` ≥ 20, `tmux`, `openssl` (self-signed cert). On **Linux**
`node-pty` compiles from source (upstream ships macOS/Windows binaries only), so
the npm install also needs `python3`, `make`, a C++ compiler and your node's
headers — Debian/Ubuntu `sudo apt install build-essential python3`, openSUSE
`sudo zypper in gcc-c++ make python3 nodejs-devel`.

### Quick install (one command)

```sh
curl -fsSL https://raw.githubusercontent.com/aginies/tmux-webhub/master/install.sh | sh
```

It checks the prereqs, installs the npm package (into `~/.npm-global` when the
global prefix is not writable, rather than asking you to sudo the whole script)
and runs `tmux-webhub setup`, which writes `~/.tmux-webhub/config.json` (generated
token, cert/key paths pinned, a `localhost` host), a systemd **user** unit for
*this* install (enabled; linger optional) and prints the URL + token. Open it.

Prefer to read the script before it runs, or to skip it entirely:

```sh
curl -fsSL https://raw.githubusercontent.com/aginies/tmux-webhub/master/install.sh -o install.sh
less install.sh && sh install.sh
npm install -g tmux-webhub && tmux-webhub setup     # no script at all
```

`install.sh` ([in this repo](install.sh)) also takes `--version <v>`,
`--prefix <dir>`, `--no-setup`, `--yes` (non-interactive), `--no-systemd`,
`--dry-run` and `--uninstall`.

> **`tmux-webhub setup` on its own** (tarball, git checkout, or re-run later) does
> the same: config + systemd **user** unit pointing at your install + URL/token.
> It **migrates** an existing config (token/hosts/2FA/cert) instead of resetting
> it; `--dry-run` previews, `--yes` is non-interactive. The numbered steps below
> are the manual equivalent.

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

The server looks for `config.json` in `$PC_CONFIG_FILE`, else in the **directory
you start it in**, else next to `server.js`. With a global install, keep it in its
own directory and start it from there:

```sh
mkdir -p ~/.tmux-webhub && cd ~/.tmux-webhub
cp "$(npm root -g)/tmux-webhub/config.example.json" ./config.json
# then edit: set a token, add your hosts
```

Relative `cert` / `key` paths resolve against the config file's directory, so the
self-signed cert lands in `~/.tmux-webhub/.certs/` (in a git checkout, next to
`server.js`).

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

- No `ssh` = commands run **locally**; with `ssh` the host is reached over SSH
  as the daemon user (their keys/agent), key auth only — so `~/.ssh/known_hosts`
  needs each host key.
- `cmd` is the command started in new sessions (default `pi`); set `PI_CMD` or a
  per-host `cmd` for anything else (`pi-bolt`, `htop`, `bash`).

### 4. Run it

```sh
tmux-webhub        # from the config directory; or: PC_CONFIG_FILE=~/.tmux-webhub/config.json tmux-webhub
```

The first start generates a self-signed TLS cert in `.certs/` in the config
directory; the browser shows a one-time "insecure connection" interstitial —
accept it. Then open **https://<host>:8787** and enter the token from
`config.json`. The cookie keeps you logged in for 30 days; ⚙ → *Log out* signs
out (with 2FA enrolled, that also deletes the session server-side).

**Two-factor (TOTP).** Set `"twoFA": "required"` (or `"optional"`) and restart.
The first login enrolls it: scan the QR with any authenticator app (or type the
base32 secret), confirm with a 6-digit code. From then on every login needs
**token + code**, and the token alone grants nothing (page, API, WebSocket);
wrong codes share the token rate limit. Disable from ⚙ → *two-factor* with a
fresh code (phone in hand); if the phone is lost, delete the `totp` key in
`config.json`. Full model — TLS, cookies, CSRF, rate limiting — in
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

## Stop / restart / daemonize

- **Stop:** `Ctrl+C`, or `pkill -f 'node server.js'`.
- **Restart** with new server settings: stop, edit `config.json` (or the ⚙
  editor), start again.
- **After an update, reload with the cache bypassed** — if the page still shows
  the old UI (Space view, a dialog, a stale style), force a full reload:
  `Ctrl+Shift+R` / `Ctrl+F5` (or DevTools → Network → *Disable cache*), and on
  mobile clear the site data. The server serves its own files (`app.js`,
  `town.js`, `space-art.js`) as `no-cache` + ETag, so a normal reload normally
  revalidates — but a proxy, an aggressive browser cache or a long-lived tab can
  still hand you the previous bundle after the upgrade. Hard-reloading is the
  fix, and it is the first thing to try before reporting a UI bug.
- **Keep it alive** without a terminal — the wizard writes a correct unit (right
  `ExecStart`/`WorkingDirectory`) and enables it:
  ```sh
  tmux-webhub setup
  ```
  Or a plain background process:
  ```sh
  setsid nohup node server.js >> tmux-webhub.log 2>&1 &
  ```
  Or a systemd **user** unit by hand (repo ships `deploy/tmux-webhub.service`):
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

The server logs to stderr (the systemd journal picks it up). `info` (default):
logins, host add/remove/toggle, offline/online transitions, attach failures,
crashes. `debug` adds every ssh/local command (duration + exit status), per-host
poll results and an HTTP/WS access line.

```sh
journalctl --user -u tmux-webhub -f                # follow the log
PC_LOG_LEVEL=debug systemctl --user restart tmux-webhub   # verbose, via unit
PC_LOG_LEVEL=debug node server.js                  # verbose, foreground
node server.js --debug                             # same, as a flag
```

Precedence: `PC_LOG_LEVEL` > `"logLevel"` in `config.json`
(`debug`/`info`/`warn`/`error`) > `--debug` > `info`. A level change needs a
restart.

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
`?token=` query string stays out of the log lines.

**From the browser / phone** — `GET /api/debug` (authed) shows what the server
sees now — version, uptime, log level, WS client count and per-host
`state` / `lastPollAt` / `lastError` / session count — no shell needed:

```sh
curl -k -b 'pc_token=…' https://host:8787/api/debug | jq
```

**File log** — `"logFile"` in `config.json` (e.g. `"tmux-webhub.log"`, relative to
the install dir) also appends JSON lines to a file, rotated 5 MB × 3. Off by
default; the journal is the primary sink.

## Uninstall

```sh
tmux-webhub uninstall
```

Stops + disables + removes the systemd user unit, offers to disable linger, runs
`npm uninstall -g tmux-webhub` (npm installs only) and removes the config dir
`~/.tmux-webhub` — that last one is **prompted**, since it deletes the access
token, the TOTP secret (enrollment wiped) and the TLS cert (regenerated on next
run). `--yes` is non-interactive, `--keep-config` keeps the dir. For a git
checkout it prints the `rm -rf <checkout>`; it never deletes a repo itself.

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

The ⚙ button edits `config.json` from the browser; the write is atomic and
JSON-validated, so a broken file can never be saved.

![Config editor](images/settings.png)

- **Hosts** — "+ Add host" appends a row (`name`, `ssh` = `user@host[:port]`, empty
  = local, `cmd`, on/off switch); ↑/↓ reorder, ✕ removes. **Live-reloaded** — a new
  host is polled immediately, no restart.
- **Bind address** — `host` offers `0.0.0.0` plus every real address of the server
  (fetched live).
- **Token** — always masked; typing a new value replaces it.
- **Two-factor** — enrollment state; disable with a fresh 6-digit code.
- **Theme** — Space (default), classic dark, light, or high contrast (browser
  only, `localStorage`).
- **Crew** — Minions, evil minions or astronauts in the Space view (browser only,
  applies live).
- **Log out** — ends this browser's session (with 2FA: deleted server-side).

Theme and crew detail: [FEATURES.md](FEATURES.md#themes-and-crew).

Host list, per-host `cmd` and `token` apply immediately (hot-reloaded); server
settings (`port`, `tls`, `cert`, `key`, `pollMs`, `netDisplay`, `windows`,
`twoFA`, `logLevel`, `logFile`) need a restart.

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

The overview above is enough to run it. Under the hood, the full config
reference, the REST API and the security model:

- **[FEATURES.md](FEATURES.md)** — the full feature list: sessions and hosts,
  activity and notifications, the Space station view, themes and crew, the
  virtual keyboard.
- **[docs/CONFIG.md](docs/CONFIG.md)** — every config field, env var, the
  `pitux` helper, and daemonizing.
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — how attaching, the
  session poller, SSH connection pooling, backpressure, the network readout, and
  pi activity work.
- **[docs/API.md](docs/API.md)** — the REST API for creating, killing, resizing,
  and sending keys to sessions, plus host management and auth.
- **[docs/SECURITY.md](docs/SECURITY.md)** — the full security model (TLS, token
  auth, TOTP two-factor, CSRF, rate limiting, session cookies).
