# tmux-webhub REST API

tmux-webhub exposes a REST API for programmatic control of tmux sessions and hosts. All endpoints are authenticated using the same token as the web UI.

## Authentication

Pass the token via the `Authorization: Bearer <token>` header:

```bash
curl -H "Authorization: Bearer your-token" https://localhost:8787/api/sessions
```

The token is configured in `config.json` (`token` field) or via the `PC_TOKEN` environment variable.

**With 2FA enrolled** (`"twoFA": "required"`/`"optional"` + a TOTP secret), the
bare token is no longer accepted — not as a cookie, not as `?token=`, and not as
a `Bearer` header. Log in with token + code and reuse the session cookie:

```bash
curl -k -c cj.txt -X POST https://localhost:8787/login \
  -H 'Content-Type: application/json' \
  -d '{"token":"your-token","code":"123456"}'
curl -k -b cj.txt https://localhost:8787/api/sessions
```

The session cookie lives 30 days in server memory (a restart invalidates it).

## Base URL

```
https://localhost:8787/api
```

(Use `http://` if TLS is disabled in config.)

## Session Management

### List all sessions

```http
GET /api/sessions
```

Returns sessions for all hosts, including state (ok/slow/offline) and activity.
Also carries the UI hints the **+New** modal needs:

- `pi` — the server's default command (config `cmd` / `PI_CMD`)
- `cmdPresets` — the quick-command chips: `[{ "label", "cmd", "icon" }]` from
  config `cmdPresets`, or the built-in defaults (pi, pi-bolt, gemini, bash,
  claude). `icon` names a built-in glyph or is a literal emoji
- `pollMs`, `configError`, `net`, `polling`

### Create a session

```http
POST /api/sessions
Content-Type: application/json

{
  "host": "myhost",
  "name": "my-session",
  "cwd": "~",
  "cmd": "bash"
}
```

- `host` (required): Host name from config
- `name` (required): Session name (alphanumeric, `.`, `_`, `-`, must start with letter/digit)
- `cwd` (optional): Working directory (default: `~`)
- `cmd` (optional): Command to run — a preset's `cmd` or any custom command
  (≤ 512 chars, no newlines); default: per-host config or `pi`

Response: `{"ok": true, "host": "myhost", "name": "my-session"}`

### Get session details

```http
GET /api/sessions/:host/:name
```

Response: `{"host": "myhost", "name": "my-session", "attached": 0, "cwd": "/home/user", "activity": false}`

### Kill a session

```http
DELETE /api/sessions/:host/:name
```

Response: `{"ok": true, "host": "myhost", "name": "my-session"}`

### Rename a session

```http
POST /api/sessions/rename
Content-Type: application/json

{
  "host": "myhost",
  "from": "old-name",
  "to": "new-name"
}
```

Response: `{"ok": true, "host": "myhost", "from": "old-name", "to": "new-name"}`

### Send keys to a session

```http
POST /api/sessions/:host/:name/send-keys
Content-Type: application/json

{
  "keys": ["Enter"]
}
```

Send up to 8 keys in sequence. Key names follow tmux's syntax:
- Named keys: `Enter`, `Escape`, `Tab`, `Space`, `Up`, `Down`, `Left`, `Right`, `Pageup`, `Pagedown`, `Home`, `End`, `Delete`, `Insert`, `F1`-`F10`
- Characters: `a`-`z`, `0`-`9`, `;`, `,`, `.`, `/`
- Modified keys: `C-a` (Ctrl+A), `M-a` (Alt+A), `C-M-a` (Ctrl+Alt+A)
- Shift: `S-A` (Shift+A → `A`), `S-1` (Shift+1 → `!`)

Examples:
```json
{"keys": ["Enter"]}
{"keys": ["ls", "-la", "Enter"]}
{"keys": ["C-c"]}
{"keys": ["Escape"]}
```

Response: `{"ok": true, "host": "myhost", "name": "my-session", "keys": ["Enter"]}`

### Resize terminal

```http
POST /api/sessions/:host/:name/resize
Content-Type: application/json

{
  "cols": 80,
  "rows": 24
}
```

- `cols`: 2-1000
- `rows`: 2-500

Response: `{"ok": true, "host": "myhost", "name": "my-session", "cols": 80, "rows": 24}`

### Read a pane's scrollback (no attach)

```http
GET /api/sessions/:host/:name/capture?lines=100
```

Reads the pane like `tmux capture-pane -p -S -N` would: no client is attached, so the
session keeps its size, its focus and its foreground program. That is the difference
from attaching through the web UI, which is a real `tmux attach-session` and therefore
resizes the pane to the browser's geometry.

- `lines` (optional, default `100`): how far back to read, clamped to `20`-`2000`

Response: `{"host": "myhost", "name": "my-session", "lines": 100, "text": "…"}`

`404` when the session does not exist (names are matched exactly — `dem` does not
resolve `demo`).

### Windows

Each session in `GET /api/sessions` carries its tmux windows when the server has them
enabled (`"windows": false` in config.json removes the field entirely):

```json
"windows": [ {"i": 0, "name": "tmux", "active": true}, {"i": 1, "name": "build", "active": false} ]
```

Create a window:

```http
POST /api/sessions/:host/:name/windows
Content-Type: application/json

{"name": "logs"}
```

`name` is optional (tmux derives one; duplicates are allowed — the index is the
identity). Response: `{"ok": true, "host": "myhost", "name": "my-session", "index": 2}`.

Switch the current window:

```http
POST /api/sessions/:host/:name/select-window
Content-Type: application/json

{"index": 1}
```

An attached client follows the session's active window, so this does not reconnect —
the terminal simply repaints onto the chosen window. Response carries the index.

## Host Management

### List all hosts

Included in `GET /api/sessions` response.

### Add a host

```http
POST /api/hosts
Content-Type: application/json

{
  "name": "newhost",
  "ssh": "user@host",
  "cmd": "pi-bolt"
}
```

- `name` (required): Host name
- `ssh` (optional): SSH target (omit for local host). An optional port may be
  appended — `user@host:2222` — and is passed to ssh as `-p 2222`.
- `cmd` (optional): Default command for new sessions

Response: `{"ok": true, "host": "newhost"}`

### Remove a host

```http
DELETE /api/hosts/:name
```

Response: `{"ok": true, "host": "newhost"}`

### Update a host

```http
PUT /api/hosts/:name
Content-Type: application/json

{
  "ssh": "user@newhost",
  "cmd": "bash"
}
```

Only update fields you specify.

Response: `{"ok": true, "host": "newhost"}`

### Toggle host enabled/disabled

```http
POST /api/hosts/toggle
Content-Type: application/json

{
  "host": "myhost"
}
```

Response: `{"ok": true, "host": "myhost", "enabled": true}`

## Configuration

### Get config

```http
GET /api/config
```

Returns the current config with token redacted.

### Update config

```http
PUT /api/config
Content-Type: application/json

{
  "port": 8787,
  "token": "new-token",
  "hosts": [...]
}
```

Requires CSRF token from `GET /api/config` response.

Validated fields: `port`, `host`, `pollMs`, `tls`, `cert`, `key`, `hosts`,
`cmdPresets` (array of ≤ 24 `{ label?, cmd, icon? }`, `cmd` non-empty, ≤ 512
chars, no newlines), `twoFA`, `totp`.

## Two-Factor (2FA)

### Get 2FA status

```http
GET /api/totp/status
```

Public (no auth) — the login page uses it to decide whether to ask for a
code.

Response: `{"mode": "required" | "optional" | null, "enrolled": true}`

### Disable 2FA

```http
POST /api/totp/disable
Content-Type: application/json

{"code": "123456"}
```

The current TOTP code proves the phone is in hand.

Response: `{"ok": true}`. Errors: `400` not enrolled, `401` wrong code.

## Directory Completion

```http
GET /api/dirs?host=myhost&path=/home/user
```

Returns subdirectories of the given path for autocomplete.

## Diagnostics

### Debug info

```http
GET /api/debug
```

Server vitals for troubleshooting: version, node, pid, uptime, log level/file,
live WS client count, heap usage, config parse errors, and per-host poll state
(state, last poll time, last error, session count).

### Network interfaces

```http
GET /api/net-interfaces
```

The server's non-loopback IPv4/IPv6 addresses, offered as suggestions in the
⚙ bind-address field (the browser has no view of the server's interfaces, so
the list is computed server-side and auth-gated — it leaks local IPs).

Response: `{"addresses": ["192.168.1.10", …]}`

## Version

```http
GET /api/version
```

Response: `{"version": "0.2.5"}`

## Logout

```http
POST /api/logout
```

Ends this browser's session: deletes the server-side 2FA session record (if
any) and clears the cookie. Raw-token clients are unaffected (the token stays
valid).

Response: `{"ok": true}`

## Error Responses

All endpoints return JSON error objects on failure:

```json
{"error": "unknown host"}
{"error": "bad session name: start with letter/digit, then letters, digits, . _ -"}
{"error": "failed to send key Enter: no such session"}
```

HTTP status codes:
- `200`: Success
- `400`: Bad request (validation error)
- `401`: Unauthorized (wrong/missing token)
- `404`: Not found (host/session doesn't exist)
- `405`: Method not allowed
- `500`: Server error
- `502`: Bad gateway (tmux/ssh command failed)
- `504`: Gateway timeout
