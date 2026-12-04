#!/usr/bin/env node
'use strict';
const http = require('http');
const https = require('https');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFile, execFileSync } = require('child_process');
const WebSocket = require('ws');
const pty = require('node-pty');

// ---------- subcommands ----------
// Dispatch BEFORE the fatal config load below, so `setup`/`uninstall` work even
// when no config.json exists yet (setup is what creates it). setup.js manages its
// own process.exit; the `return` keeps the server from starting.
const _sub = process.argv[2];
if (_sub === 'setup' || _sub === 'uninstall') {
  require('./setup.js').main(_sub, process.argv.slice(3));
  return;
}

// ---------- config (single file: server settings + hosts) ----------
// Where the config lives, in order: PC_CONFIG_FILE, then ./config.json (what the docs
// promise: "the directory you start it in"), then the install dir's config.json. The cwd
// step is what makes a global npm install work — its __dirname is
// /usr/lib/node_modules/tmux-webhub, where nobody puts a config — while a git checkout,
// `node /path/to/server.js` and the tests (which always set PC_CONFIG_FILE) resolve
// exactly as before.
const CONFIG_FILE = (() => {
  if (process.env.PC_CONFIG_FILE) return path.resolve(process.env.PC_CONFIG_FILE);
  const local = path.resolve('config.json');
  if (fs.existsSync(local)) return local;
  return path.join(__dirname, 'config.json');
})();
// Relative cert/key paths are anchored on the CONFIG file's directory, not the install
// directory: a global install is root-owned (its own .certs/ is not writable by the
// user running it), while setup pins absolute paths anyway and a git checkout keeps
// config.json next to server.js — so nothing that worked before moves.
const CONFIG_DIR = path.dirname(CONFIG_FILE);
// session-name rule — the SINGLE source of truth. There is no shared module (no build
// step), so it MUST be mirrored verbatim in the client (public/app.js: NAME_RE, used
// by both the rename and new-session modals) and in pitux (valid_name): a drift lets
// the client accept a name the server later rejects, or reject one the server would
// accept. Keep all three copies identical by hand.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// validate a raw config's hosts array → the well-formed hosts (bad entries dropped,
// never invented). Single source of truth for host shape, shared by startup + runtime.
function parseHosts(raw) {
  const list = (raw && raw.hosts) || [];
  return list.filter((h) => h && typeof h.name === 'string' && NAME_RE.test(h.name) && (!h.ssh || typeof h.ssh === 'string') && (!h.cmd || typeof h.cmd === 'string'));
}
// read + parse the config file. fatal (startup) → exit(1) on error; non-fatal (runtime)
// → throw so the caller can keep its last-good state.
function readConfig(fatal) {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    if (!fatal) throw e;
    console.error(`tmux-webhub: cannot read config: ${CONFIG_FILE}\ncopy config.example.json to config.json and edit it (${e.message})`);
    process.exit(1);
  }
}
// Atomic config write: write a temp file then rename over the target, so a
// concurrent reader never sees a half-written file. Returns an error message
// on failure, null on success (the caller owns the HTTP response).

// read version from package.json
let VERSION = 'unknown';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;
} catch {}
function writeConfigAtomic(obj) {
  const tmp = CONFIG_FILE + '.tmp-' + process.pid;
  try {
    // 0600: the config holds the token + TOTP secret — the default umask would leave
    // the temp file world-readable during the write, and the rename would downgrade a
    // hand-tightened 0600 config.json to 0644
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, CONFIG_FILE);
    return null;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    return e.message;
  }
}
// HTTP-edge wrappers around the config I/O: both reply 500 themselves and return
// `undefined` (load) / `false` (save) on failure, so a handler just
// `const cfg = await loadConfig(send); if (cfg === undefined) return;`.
// NOTE: they deliberately do NOT touch the caches — configTouched()/resetHostCache()
// stay at the call sites, because handleHostToggle pairs configTouched() with
// invalidateHost(name) instead of a blanket reset.
async function loadConfig(send) {
  try {
    return readConfig(false);
  } catch (e) {
    send(500, { error: 'cannot read config: ' + e.message });
    return undefined;
  }
}
async function saveConfig(cfg, send) {
  const werr = writeConfigAtomic(cfg);
  if (werr) { send(500, { error: 'cannot write config: ' + werr }); return false; }
  return true;
}
const CONFIG = readConfig(true);
const HOST = process.env.PC_HOST || CONFIG.host || '0.0.0.0';
const PORT = parseInt(process.env.PC_PORT || CONFIG.port || '8787', 10);
// config-file access token, hot-reloaded: stat-gated re-read (like loadHosts/totpSecret)
// so a runtime edit via PUT /api/config takes effect without a restart. PC_TOKEN env
// always wins and is NOT hot-reloaded — it is a deployment-time setting.
let tokenCache = { mtimeNs: null, value: '', statAt: 0 };
function token() {
  const env = process.env.PC_TOKEN;
  if (env) return env;
  const now = Date.now();
  // time-gate the statSync like loadHosts (token() runs on every request/WS): the
  // config file can only matter after CFG_STAT_GATE_MS, so the cached value is safe
  // until then (per-request cost: zero). An empty value is never gated — we must notice
  // a token being added at once so auth kicks in immediately.
  if (tokenCache.value !== '' && now - tokenCache.statAt < CFG_STAT_GATE_MS) return tokenCache.value;
  tokenCache.statAt = now;
  try {
    const mtimeNs = fs.statSync(CONFIG_FILE, { bigint: true }).mtimeNs;
    if (tokenCache.mtimeNs !== mtimeNs) {
      const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      tokenCache = { mtimeNs, value: (typeof c.token === 'string' && c.token) ? c.token : '', statAt: now };
    }
  } catch { /* unreadable → keep last good value */ }
  return tokenCache.value;
}
// two-factor: "required" (login forces enrollment while no secret is set) or
// "optional" (code step only once a secret is enrolled). Absent = 2FA off.
// Read at startup (changing twoFA needs a restart); the SECRET itself is hot-reloadable. TOKEN is hot-reloadable too (see token()).
const TWOFA = CONFIG.twoFA === 'required' || CONFIG.twoFA === 'optional' ? CONFIG.twoFA : null;
const TLS = process.env.PC_TLS !== undefined ? process.env.PC_TLS !== 'false' : CONFIG.tls !== false;
const CERT = path.resolve(CONFIG_DIR, CONFIG.cert || '.certs/cert.pem');
const KEY = path.resolve(CONFIG_DIR, CONFIG.key || '.certs/key.pem');
// Secure flag on cookies: only over TLS. Over plain http:// (tls:false dev mode) a
// Secure cookie is never sent by the browser, so cookie auth would silently never
// persist — drop it so dev auth keeps working without TLS.
const COOKIE_SECURE = TLS ? 'Secure' : '';
// default command for new sessions: config "cmd" (editable in the ⚙ UI) → PI_CMD env → pi
const PI_CMD = (typeof CONFIG.cmd === 'string' && CONFIG.cmd) || process.env.PI_CMD || 'pi';
// Quick-command presets: the icon chips in the +New modal that fill the command
// field (the free-text field stays, so any command still works). config
// "cmdPresets" replaces the built-in list; each entry is { label, cmd, icon }
// where icon is a name the client knows (pi/bolt/gemini/bash/claude/robot/term)
// or a literal emoji. Hot-reloaded with the same stat gate as token()/loadHosts().
const DEFAULT_CMD_PRESETS = [
  { label: 'Pi', cmd: 'pi', icon: 'pi' },
  { label: 'Pi-Bolt', cmd: 'pi-bolt', icon: 'bolt' },
  { label: 'Gemini', cmd: 'gemini', icon: 'gemini' },
  { label: 'Bash', cmd: 'bash', icon: 'bash' },
  { label: 'Claude', cmd: 'claude', icon: 'claude' },
];
const MAX_PRESETS = 24;
// Drop unusable entries instead of failing the whole config read: a preset is
// only a UI shortcut, and an empty/invalid one must never reach `sh -c`.
function normalizeCmdPresets(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const p of list) {
    if (out.length >= MAX_PRESETS) break;
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const cmd = typeof p.cmd === 'string' ? p.cmd.trim() : '';
    if (!cmd || cmd.length > 512 || /[\r\n]/.test(cmd)) continue;
    const label = (typeof p.label === 'string' && p.label.trim())
      ? p.label.trim().slice(0, 32)
      : cmd.split(/\s+/)[0].slice(0, 32);
    const icon = (typeof p.icon === 'string' && p.icon.trim()) ? p.icon.trim().slice(0, 32) : '';
    out.push(icon ? { label, cmd, icon } : { label, cmd });
  }
  return out;
}
let presetsCache = { mtimeNs: null, value: DEFAULT_CMD_PRESETS, statAt: 0 };
function cmdPresets() {
  const now = Date.now();
  if (now - presetsCache.statAt < CFG_STAT_GATE_MS) return presetsCache.value;
  presetsCache.statAt = now;
  try {
    const mtimeNs = fs.statSync(CONFIG_FILE, { bigint: true }).mtimeNs;
    if (presetsCache.mtimeNs !== mtimeNs) {
      const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      const list = normalizeCmdPresets(c.cmdPresets);
      // an empty array is a valid "no chips" request; anything unusable keeps the defaults
      presetsCache = { mtimeNs, value: (list && list.length) ? list : (Array.isArray(c.cmdPresets) ? [] : DEFAULT_CMD_PRESETS), statAt: now };
    }
  } catch { /* unreadable → keep the last good list */ }
  return presetsCache.value;
}
const PUBLIC_DIR = path.join(__dirname, 'public');
// tunables (named so the two ends of a value can't drift)
const SLOW_MS = 2000;              // a host slower than this to answer is "slow"
const CMD_TIMEOUT_MS = 5000;       // default per-command timeout (list/dirs)
const BUF_4MB = 4 * 1024 * 1024;   // maxBuffer: list-sessions / runOn default
// poll period (ms): config "pollMs" (clamped so a typo can't hammer the hosts or
// freeze the UI). Restart-scoped like the other server settings.
const POLL_MS = Math.min(60000, Math.max(1000, parseInt(CONFIG.pollMs, 10) || 5000));
// the first /api/sessions before the startup prewarm finished blocks on the cold
// poll — capped so dead hosts (ConnectTimeout) and cold SSH handshakes can't hold
// the page for tens of seconds; after the cap the client gets polling:true and its
// next poll picks up the rest
const FIRST_POLL_CAP_MS = 4000;
const ACTIVE_WINDOW_MS = 2 * POLL_MS; // a session is "active" if it produced output within this window
// an OFFLINE host (ssh failed) is not re-polled every cycle: a dead host stays dead
// for minutes, and every check costs its full ConnectTimeout (~2 s) — retry at most
// once per this interval. Any host that answers (ok/slow) is polled every cycle.
const OFFLINE_RETRY_MS = 30000;
// bandwidth readout (header ↓/↑ + /api/sessions "net"): config "netDisplay"
// (default on). When off the socket hooks aren't attached at all — nothing is counted.
const NET_DISPLAY = CONFIG.netDisplay !== false;
// tmux windows (config "windows", default on): the poll asks each host for ONE extra
// `list-windows -a` (a single fork for every session on that host, ~2-5 ms) so the
// client can draw a window strip and switch windows without typing C-b n blind. Off
// ⇒ the payload is exactly what it was before (no windows[] at all). Restart-scoped,
// like the other poll settings: it changes what the poll script does.
const WINDOWS_ENABLED = CONFIG.windows !== false;
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // brute-force guard window
// WS terminal backpressure: a slow/throttled client (high-latency link, background tab)
// must not grow the socket write queue without bound — pause the pty above
// WS_PAUSE_BYTES, resume once the queue drains back under WS_RESUME_BYTES
// (hysteresis so we don't flap pause/resume at a single threshold)
const WS_PAUSE_BYTES = 8 * 1024 * 1024;
const WS_RESUME_BYTES = 2 * 1024 * 1024;

// ---------- logging ----------
// Tiny built-in logger (no dependency): `2026-01-01T00:00:00.000Z [warn] [ssh] msg key=value`.
// Goes to stderr (the systemd journal picks it up; stdout stays free for the startup
// line, which the smoke test waits for). Level: PC_LOG_LEVEL env > config "logLevel"
// > --debug flag > "info". Scopes: poll, ssh, ws, http, auth, config, process.
// Secret-bearing keys (token/totp/secret/cookie/password) are masked, never logged.
const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let logLevel = (() => {
  const env = (process.env.PC_LOG_LEVEL || '').toLowerCase();
  if (LOG_LEVELS[env]) return env;
  const cfg = String(CONFIG.logLevel || '').toLowerCase();
  if (LOG_LEVELS[cfg]) return cfg;
  return process.argv.includes('--debug') ? 'debug' : 'info';
})();
// last non-empty line of a string (stderr is usually multi-line; the last line is
// the actual error, the rest is ssh/tmux preamble)
const lastLine = (s) => (s || '').trim().split('\n').pop();
// tmux reports a vanished target in several spellings ("can't find pane: …",
// "no such session", …). One pattern for the session-targeted calls, one wider
// one where a WINDOW may also be missing — both mapped to a 404 by the caller,
// which keeps its own message ('session not found' vs 'window not found').
const TMUX_NO_SESSION = /can't find (session|pane)|no such session|session not found/i;
const TMUX_NO_WINDOW = /can't find (session|window|pane)|no such session|session not found/i;
// tmux's stderr for a failed command, with the 'failed' fallback the REST handlers
// use when the output is empty.
const tmuxErr = (r) => lastLine(r.stderr || r.stdout) || 'failed';
const log = {
  setLevel(name) { if (LOG_LEVELS[name]) logLevel = name; },
  _write(level, scope, msg, ctx) {
    if (LOG_LEVELS[level] < LOG_LEVELS[logLevel]) return;
    const ts = new Date().toISOString(); // one timestamp for both sinks
    const entries = [];
    let line = `${ts} [${level}] [${scope}] ${msg}`;
    if (ctx) for (const [k, v] of Object.entries(ctx)) {
      if (v === undefined || v === null || v === '') continue;
      const s = (typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 300);
      const masked = /(token|totp|secret|cookie|password)/i.test(k) ? '***' : s;
      entries.push([k, masked]);
      line += ` ${k}=${masked}`;
    }
    process.stderr.write(line + '\n');
    if (logFileFd !== null) {
      try {
        const obj = { ts, level, scope, msg };
        for (const [k, v] of entries) obj[k] = v;
        const line = JSON.stringify(obj) + '\n';
        fs.writeSync(logFileFd, line);
        logFileSize += Buffer.byteLength(line);
        if (logFileSize >= LOG_FILE_MAX) logFileRotate();
      } catch { /* the file sink is best-effort and must never take the server down */ }
    }
  },
  debug(scope, msg, ctx) { this._write('debug', scope, msg, ctx); },
  info(scope, msg, ctx) { this._write('info', scope, msg, ctx); },
  warn(scope, msg, ctx) { this._write('warn', scope, msg, ctx); },
  error(scope, msg, ctx) { this._write('error', scope, msg, ctx); },
};
// Optional file sink: config "logFile" (path; relative paths resolve against the
// install dir, like cert/key). Off by default — the journal is the primary sink.
// JSON lines, size-rotated: 5 MB × 3 (file → .1 → .2).
const LOG_FILE_MAX = 5 * 1024 * 1024;
let logFile = null;
let logFileFd = null;
let logFileSize = 0; // in-memory size: avoids an fstatSync syscall per log line
function logFileRotate() {
  try {
    fs.closeSync(logFileFd);
    for (let i = 1; i >= 0; i--) {
      const from = i === 0 ? logFile : `${logFile}.${i}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${logFile}.${i + 1}`);
    }
    logFileFd = fs.openSync(logFile, 'a');
    logFileSize = fs.fstatSync(logFileFd).size;
  } catch { logFileFd = null; }
}
function logFileInit() {
  const p = (typeof CONFIG.logFile === 'string' && CONFIG.logFile) ? path.resolve(__dirname, CONFIG.logFile) : null;
  if (!p) return;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    logFile = p;
    logFileFd = fs.openSync(p, 'a');
    logFileSize = fs.fstatSync(logFileFd).size;
    log.info('log', `file logging → ${p} (rotates at 5 MB × 3)`);
  } catch (e) {
    console.error(`tmux-webhub: cannot open logFile ${p} (${e.message}) — file logging off`);
  }
}
logFileInit();

// key-auth only (no password prompts); ServerAlive detects a dead host so the pty exits.
// ControlMaster: reuse ONE authenticated ssh connection per host (ssh ~100 ms → ~5 ms);
// ControlPersist keeps it warm 60 s after the last command so the 4 s poller never re-auths.
// ControlPath is a short hash of the target: %C's 40-char hash plus ssh's random suffix
// can exceed the ~108-char Unix socket path limit under long TMPDIRs (no tokens → no suffix).
const CM_DIR = path.join(os.tmpdir(), 'tc-cm-' + (process.getuid ? process.getuid() : 0));
fs.mkdirSync(CM_DIR, { recursive: true, mode: 0o700 });
try { fs.chmodSync(CM_DIR, 0o700); } catch {} // directories created before the mode was set
// crash leftovers: a stale master socket makes ssh fail with "Control socket connect ..."
// instead of opening a fresh master — clear the directory at startup (single-instance app)
for (const f of fs.readdirSync(CM_DIR)) {
  if (f.startsWith('cm-')) { try { fs.unlinkSync(path.join(CM_DIR, f)); } catch {} }
}
const cmPath = (target) => path.join(CM_DIR, 'cm-' + crypto.createHash('md5').update(target).digest('hex').slice(0, 8));
// config "ssh" may carry an optional port: `user@host:2222`. OpenSSH does NOT parse
// that — it would try to resolve a hostname literally called "host:2222" — so split
// it off and pass ssh's own `-p`. Callers use sshSplit(host.ssh).target as the
// destination; cmPath() is keyed on the FULL string, so the same box on two ports
// gets two separate ControlMaster sockets.
function sshSplit(ssh) {
  const m = /^(.*?):(\d{1,5})$/.exec(ssh);
  if (m) {
    const port = parseInt(m[2], 10);
    if (port >= 1 && port <= 65535) return { target: m[1], port };
  }
  return { target: ssh, port: 0 };
}
const SSH_OPTS = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=5',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=2',
  '-o', 'ControlMaster=auto',
  '-o', 'ControlPersist=60',
];
// ControlPath is per-host, so it is appended where the ssh target is known; a
// configured ":port" becomes `-p` here (see sshSplit), so every code path that
// builds an ssh command gets it for free.
const sshOptsFor = (host, base) => {
  if (!host.ssh) return base;
  const { port } = sshSplit(host.ssh);
  return [...(port ? [...base, '-p', String(port)] : base), '-o', `ControlPath=${cmPath(host.ssh)}`];
};
// polls fail fast (2 s) so a dead host never holds up the poller; WS attach keeps 5 s
const POLL_SSH_OPTS = SSH_OPTS.flatMap((o) => (o === 'ConnectTimeout=5' ? ['ConnectTimeout=2'] : [o]));

// ---------- hosts ----------
// config.json: { port, host, token, tls, cert, key, hosts: [ { "name": "localhost" }, { "name": "station2", "ssh": "user@host", "cmd": "pi-bolt" } ] }
// no "ssh" key → commands run locally. cmd: per-host command started in new sessions (any command, default PI_CMD)
// no "ssh" key → commands run locally. Live-editable: re-read only when the file's mtime
// changes (statSync is cheap; the read+parse used to run on every call). On parse error
// keep the LAST GOOD list (never invent a host that can receive sessions).
let lastGoodHosts = null;
let configError = null;
let cfgMtimeNs = null;
let cfgHosts = null;
let cfgStatAt = 0;
const CFG_STAT_GATE_MS = 500; // hostByName() runs on every request/WS: stat at most twice a second
// name → host, rebuilt whenever loadHosts (re)assigns cfgHosts; hostByName() does an O(1)
// get instead of an O(#hosts) .find on every WS attach and POST /api/sessions|rename|dirs.
let hostByNameMap = null;
function loadHosts() {
  const now = Date.now();
  // time-gate the statSync: it used to run on the event loop for EVERY request and
  // WS connection; the file can only matter after CFG_STAT_GATE_MS, so the cached
  // list is safe until then (per-request cost: zero)
  if (cfgHosts && now - cfgStatAt < CFG_STAT_GATE_MS) return cfgHosts;
  cfgStatAt = now;
  try {
    // { bigint: true }: plain Stats has no mtimeNs (it was always undefined, so the hosts
    // list was never re-read after the first load); BigInt gives exact nanoseconds
    const mtimeNs = fs.statSync(CONFIG_FILE, { bigint: true }).mtimeNs;
    if (cfgHosts && mtimeNs === cfgMtimeNs) return cfgHosts;
    const hosts = parseHosts(readConfig(false));
    lastGoodHosts = hosts;
    configError = null;
    cfgMtimeNs = mtimeNs;
    cfgHosts = hosts;
    hostByNameMap = new Map(hosts.map((h) => [h.name, h]));
    return hosts;
  } catch (e) {
    configError = e.message;
    log.warn('config', `config unreadable (${e.message}) — keeping last good host list`);
    return lastGoodHosts || [];
  }
}

function hostByName(name) {
  loadHosts(); // keep the reload/gate behaviour (also rebuilds hostByNameMap on change)
  return (hostByNameMap && hostByNameMap.get(name)) || null;
}
// called after we write the config ourselves: don't wait out the stat gate
function configTouched() { cfgStatAt = 0; tokenCache.statAt = 0; presetsCache.statAt = 0; totpCache.statAt = 0; }

// run a command on a host (locally, or through ssh); non-interactive, so -T is fine.
// Remote: args are shell-quoted into ONE command string, because ssh joins argv with
// Validate SSH host string to prevent command injection
// Only allow: user@host, user@host:port, or just host (no shell metacharacters)
const SSH_HOST_RE = /^[a-zA-Z0-9._-]+(:[0-9]+)?$/;
const SSH_USER_HOST_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(:[0-9]+)?$/;
function validateSshHost(ssh) {
  if (!ssh || typeof ssh !== 'string') return false;
  // a ":port" suffix must be a usable port (1–65535): 0, 65536+ or a 5-digit
  // overflow would reach sshSplit, fall back to treating the whole string as the
  // hostname, and fail only later as a DNS error
  const m = /^(.*?):(\d{1,5})$/.exec(ssh);
  if (m) {
    const port = parseInt(m[2], 10);
    if (!(port >= 1 && port <= 65535)) return false;
  }
  return SSH_HOST_RE.test(ssh) || SSH_USER_HOST_RE.test(ssh);
}

// Optional ssh field for the host add/update APIs: undefined = absent (OK), '' =
// clear (OK), otherwise must be a valid SSH host. Returns an error string, or null
// if the value is acceptable.
function validateSshField(ssh) {
  if (ssh === undefined) return null;
  if (typeof ssh !== 'string') return 'ssh must be a string';
  if (ssh !== '' && !validateSshHost(ssh)) return 'invalid SSH host: ' + ssh;
  return null;
}
// Optional cmd field for the host add/update APIs: undefined = absent (OK),
// otherwise must be a string. Returns an error string, or null if acceptable.
function validateCmdField(cmd) {
  if (cmd === undefined) return null;
  if (typeof cmd !== 'string') return 'cmd must be a string';
  return null;
}

// spaces and the remote shell would otherwise re-split them (tabs in -F format etc.).
function shellQuote(s) {
  return /^[A-Za-z0-9._~/-]*$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
// one execFile → { ok, stdout, stderr, timeout }. err.killed means the timeout fired
// (not a connection failure). Shared by runOn (local/ssh) and the local `sh -c` paths.
function execFileP(file, args, opts) {
  return new Promise((resolve) => {
    execFile(file, args, opts, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', timeout: !!(err && err.killed) });
    });
  });
}
function runOn(host, args, timeoutMs = CMD_TIMEOUT_MS, maxBuffer = BUF_4MB, sshOpts = SSH_OPTS) {
  if (host.ssh) {
    // Validate SSH host string to prevent command injection
    if (!validateSshHost(host.ssh)) {
      log.warn('ssh', 'invalid SSH host rejected', { host: host.name, ssh: host.ssh });
      return Promise.resolve({ ok: false, stdout: '', stderr: `invalid SSH host: ${host.ssh}`, timeout: false });
    }
    // Build SSH command with validated host and quoted arguments
    const sshCmd = ['ssh', '-T', ...sshOptsFor(host, sshOpts), sshSplit(host.ssh).target, args.map(shellQuote).join(' ')];
    return timedRun(host, sshCmd, timeoutMs, maxBuffer);
  }
  return timedRun(host, args, timeoutMs, maxBuffer);
}
// run + log: debug on every command (host, cmd, ms), warn on failure with the last
// stderr line — this is what makes ssh problems (auth, firewall, ControlMaster death)
// visible in the journal instead of surfacing as a bare "offline" in the UI.
function timedRun(host, cmd, timeoutMs, maxBuffer) {
  const t0 = Date.now();
  // full argv (each element truncated) so the ssh options — including the `-p` port
  // derived from "user@host:2222" — are visible in the log; capped so a long script
  // argument can't flood the journal
  const desc = cmd.map((a) => (a.length > 80 ? a.slice(0, 77) + '…' : a)).join(' ').slice(0, 400);
  return execFileP(cmd[0], cmd.slice(1), { timeout: timeoutMs, maxBuffer }).then((r) => {
    const ms = Date.now() - t0;
    if (r.ok) log.debug('ssh', 'cmd ok', { host: host.name, cmd: desc, ms });
    else log.warn('ssh', r.timeout ? 'cmd timed out' : 'cmd failed', { host: host.name, cmd: desc, ms, err: lastLine(r.stderr || r.stdout) });
    return r;
  });
}

// activity: for pi / pi-bolt panes the LAST entry of pi's session JSONL is the
// source of truth (see piActive) — a TUI spinner or redraw keeps #{window_activity}
// fresh long after the agent settled. For everything else, tmux's window_activity
// (epoch seconds of last window output) is used: a working process streams output,
// an idle one goes stale. The age is measured against the HOST's own clock (echoed
// via `date +%s`), so a skewed host clock can't make every session look active or
// idle. No pane capture, hashing, or spinner parsing.
//
// One POSIX sh script for BOTH local and ssh hosts: ssh joins argv into one remote
// command string, and a local `sh` fork per poll is negligible. It prints one
// tab-separated row per session — name, attached, cwd (pane_current_path, the LIVE
// cwd of the pane's foreground process), window_activity, pane command, and (for
// pi panes) the last line of the newest session JSONL for that pane's cwd — plus a
// __NOW__ line carrying the host clock. It exits with tmux's own status so the
// no-server / offline detection below is unchanged. (The \t below are REAL tabs.)
const LIST_SH = `now=$(date +%s)
_prevWList=$1
# base64 with no line wraps, in ONE process: GNU takes -w0, BSD/macOS takes -b 0.
# Probed once per poll (1 fork), replacing a base64+tr pair per session with output —
# the newlines have to go: $cap is a single tab-separated field.
B64W="-w0"
base64 -w0 </dev/null >/dev/null 2>&1 || B64W="-b 0"
out=$(tmux list-sessions -F '#{session_name}\t#{session_attached}\t#{pane_current_path}\t#{window_activity}\t#{pane_current_command}\t#{session_created}')
st=$?
[ "$st" -eq 0 ] || printf '%s\\n' "$out" >&2
if [ -n "$out" ]; then
  printf '%s\\n' "$out" | while IFS='\t' read -r n a c w cmd created; do
    pe=''
    # tiny live preview: the pane's last 9 lines, base64 (one token, no tabs).
    # $_prevWList carries the previous poll's window_activity per session ("name:w" tokens):
    # window_activity unchanged ⇒ no output since the last poll ⇒ the pane cannot
    # have changed ⇒ emit the sentinel and let Node reuse the cached capture (the
    # __CACHED__ trick above) — no capture-pane/base64 forks while the window is idle.
    cap='__CAPCACHED__'
    prevw=''
    # newline-separated "name:w" tokens: session names may contain spaces, so the
    # for-loop splits on newlines only (same IFS trick as the pi case below)
    _if=$IFS
    IFS='
'
    for tok in $_prevWList; do
      case $tok in "$n":*) prevw=\${tok#*:} ;;
    esac
    done
    IFS=$_if
    [ -n "$prevw" ] && [ "$prevw" = "$w" ] || cap=$(tmux capture-pane -p -t "=$n:" -S -9 2>/dev/null | base64 $B64W)
    case "$cmd" in
      pi|pi-bolt)
        # a session-file append always coincides with window output, so a stale window
        # (no output for ACTIVE_WINDOW_MS) means neither the newest file nor its last
        # entry can have changed since the last fresh poll: emit the sentinel and let
        # Node reuse the cached entry — zero file I/O per poll while pi is idle
        if [ "$w" -gt 0 ] && [ $(( now - w )) -le ${ACTIVE_WINDOW_MS / 1000} ]; then
          d="$HOME/.pi/agent/sessions/-$(printf '%s/' "$c" | tr / -)-"
          # newest .jsonl's last line: set -- (builtin) picks the newest file,
          # dropping the head fork; IFS=newline keeps paths with spaces intact.
          _if=$IFS
          IFS='
'
          set -- $(ls -t "$d"/*.jsonl 2>/dev/null)
          IFS=$_if
          [ -n "$1" ] && pe=$(tail -n1 "$1" | tr '\t' ' ')
        else
          pe='__CACHED__'
        fi
        ;;
    esac
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\\n' "$n" "$a" "$c" "$w" "$cmd" "$pe" "$cap" "$created"
  done
fi
if [ "$2" = "1" ] && [ "$st" -eq 0 ]; then
  # tmux windows: ONE list-windows -a for the whole host (the -a lists every session's
  # windows), each row prefixed so Node can tell them from session rows. $2 is set by
  # the daemon from config "windows" — off means the payload stays windows-free.
  tmux list-windows -a -F '#{session_name}\t#{window_index}\t#{window_name}\t#{window_active}' 2>/dev/null | while IFS='\t' read -r wn wi wname wact; do
    printf '__WIN__%s\t%s\t%s\t%s\\n' "$wn" "$wi" "$wname" "$wact"
  done
fi
echo "__NOW__$now"
exit "$st"`;

// pi panes: while the window is stale the poll script skips the session-file read
// (an append always coincides with window output, so the last entry can't have
// changed) and emits this sentinel; Node then reuses the entry cached from the last
// fresh poll. Cache key: host + session + cwd (the pane's identity).
const PI_CACHED = '__CACHED__';
// pi panes: cache keyed by host then by pane key, so pruning a host's stale panes scans
// only that host's entries (O(sessions in host)) instead of the whole flat cache.
const piLastCache = new Map(); // hostName → (paneKey → last JSONL line)
// pane previews: the poll script emits this sentinel when a session's window_activity is
// unchanged since the last poll (no output ⇒ the pane cannot have changed); Node then
// reuses the base64 capture cached from the last fresh poll — no capture-pane/base64
// forks while the window is idle. Keyed by host then session name.
const CAP_CACHED = '__CAPCACHED__';
const capCache = new Map(); // hostName → (sessionName → { w, cap })

// pi / pi-bolt: the last session entry says what pi is doing right now.
// A final assistant message (no toolCall) means the run settled → idle. Anything
// else — user message (model call in flight), toolResult (next model call),
// assistant with toolCall (tool running / permission or ask_user pending),
// compaction — means pi is working → active. No session file (--no-session) or an
// unparseable line (mid-append) → fall back to window_activity.
function piActive(cmd, piLast, winActive) {
  if ((cmd === 'pi' || cmd === 'pi-bolt') && piLast) {
    try {
      const e = JSON.parse(piLast);
      if (e && e.type === 'message' && e.message && e.message.role === 'assistant') {
        const content = e.message.content;
        // toolCall present → a tool is running (or permission/ask_user pending) → active;
        // no toolCall → the run settled, pi waits for input → idle
        return Array.isArray(content) && content.some((c) => c && c.type === 'toolCall');
      }
      return true;
    } catch { /* partial write → window fallback */ }
  }
  return winActive;
}

async function listHostSessions(host) {
  // config "enabled": false → hidden in the UI: no ssh/tmux work at all (the host
  // stays in the state as a stub so the UI can show it dimmed and re-enable it)
  if (host.enabled === false) return { name: host.name, enabled: false, state: 'ok', sessions: [] };
  const t0 = Date.now();
  let r;
  let remoteNow = 0;
  // previous poll's window_activity per session ("name:w" tokens) — lets the script
  // skip capture-pane for windows that produced no output since then (see CAP_CACHED)
  let capMap = capCache.get(host.name);
  let prevWList = '';
  if (capMap) for (const [n, e] of capMap) prevWList += n + ':' + e.w + '\n'; // newline-separated: names may contain spaces
  const listArgs = ['sh', '-c', LIST_SH, 'sh', prevWList, WINDOWS_ENABLED ? '1' : '0'];
  if (host.ssh) {
    r = await runOn(host, listArgs, CMD_TIMEOUT_MS, BUF_4MB, POLL_SSH_OPTS);
    // a stale ControlMaster socket (crash, or the master died out-of-band) fails the
    // command with "Control socket connect ..." — unlink it and retry once with a fresh master
    if (!r.ok && /control socket|master process has not completed/i.test(r.stderr || '')) {
      try { fs.unlinkSync(cmPath(host.ssh)); } catch {}
      r = await runOn(host, listArgs, CMD_TIMEOUT_MS, BUF_4MB, POLL_SSH_OPTS);
    }
  } else {
    r = await execFileP('sh', listArgs.slice(1), { timeout: CMD_TIMEOUT_MS, maxBuffer: BUF_4MB });
  }
  const elapsed = Date.now() - t0;
  if (!r.ok) {
    if (r.timeout) return { name: host.name, state: 'slow', error: 'timed out', sessions: [] };
    const msg = (r.stderr || r.stdout || '').trim();
    // SSH itself succeeded (host is reachable) but tmux has no server/sessions: this is
    // an ONLINE host with an empty session list, not offline. tmux's message changed across
    // versions — legacy "no server running on …" / "no sessions found", tmux 3.x
    // "error connecting to /run/tmux/… (No such file or directory)", and "server exited
    // unexpectedly" when the last session was killed — so match any of them. SSH failures
    // (connection refused / timeout / permission denied / bad host) carry a different
    // phrase and correctly fall through to 'offline' below.
    if (/no server running|no sessions? (exist|found)|error connecting to|server exited unexpectedly/i.test(msg)) return { name: host.name, state: elapsed > SLOW_MS ? 'slow' : 'ok', sessions: [] };
    // no log here: timedRun already logged the command failure with the same error;
    // refreshHosts logs the online↔offline TRANSITION (the line worth keeping)
    return { name: host.name, state: 'offline', error: msg.split('\n').pop() || 'unreachable', sessions: [] };
  }
  // the __NOW__ line carries the host clock (remote for ssh, wall clock for local);
  // __WIN__ lines are the tmux windows of every session on the host; every other
  // non-empty line is one session
  const rows = [];
  const winRows = new Map(); // session name → [{ i, name, active }]
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('__NOW__')) remoteNow = parseInt(line.slice(7), 10) || remoteNow;
    else if (line.startsWith('__WIN__')) {
      const [wn, wi, wname, wact] = line.slice(7).split('\t');
      if (wn) {
        let list = winRows.get(wn);
        if (!list) { list = []; winRows.set(wn, list); }
        list.push({ i: parseInt(wi, 10) || 0, name: wname || '', active: wact === '1' });
      }
    }
    else if (line.trim()) rows.push(line);
  }
  for (const list of winRows.values()) list.sort((a, b) => a.i - b.i);
  const seenCache = new Set();
  const seenCaps = new Set();
  const sessions = rows.map((line) => {
    const [name, attached, pth, act, cmd, piLast, cap, created] = line.split('\t');
    const actSec = parseInt(act, 10) || 0;
    const ageMs = remoteNow ? (remoteNow - actSec) * 1000 : -1; // -1 = unknown clock → not active
    // window fallback: the window produced output within the last ACTIVE_WINDOW_MS
    const winActive = actSec > 0 && ageMs >= 0 && ageMs <= ACTIVE_WINDOW_MS;
    // resolve the __CACHED__ sentinel (stale window → the shell skipped the file read)
    // against the entry cached from the last fresh poll; drop it when the file is gone
    const cacheKey = host.name + '\t' + name + '\t' + (pth || '');
    seenCache.add(cacheKey);
    let piEntry = piLast;
    const hostMap = piLastCache.get(host.name);
    if (piEntry === PI_CACHED) piEntry = (hostMap && hostMap.get(cacheKey)) || '';
    else if (piEntry) {
      let hm = hostMap;
      if (!hm) { hm = new Map(); piLastCache.set(host.name, hm); }
      hm.set(cacheKey, piEntry);
    } else if (hostMap) hostMap.delete(cacheKey);
    // decode the tiny pane preview (base64 → the last 9 lines of the pane); the
    // __CAPCACHED__ sentinel reuses the capture from the last fresh poll (the window
    // produced no output since then, so the pane is unchanged)
    let preview = '';
    if (cap === CAP_CACHED) {
      const e = capMap && capMap.get(name);
      if (e) { try { preview = Buffer.from(e.cap, 'base64').toString('utf8').trim(); } catch { preview = ''; } }
    } else if (cap) {
      try { preview = Buffer.from(cap, 'base64').toString('utf8').trim(); } catch { preview = ''; }
      // created lazily here (capMap above is null on the first poll); the reference is
      // kept so later fresh rows append to the same map instead of overwriting it
      if (!capMap) { capMap = new Map(); capCache.set(host.name, capMap); }
      capMap.set(name, { w: actSec, cap });
    }
    seenCaps.add(name);
    const out = {
      name,
      attached: parseInt(attached, 10) || 0,
      cwd: pth || '',
      activity: piActive(cmd, piEntry, winActive),
      preview,
      created: parseInt(created, 10) || 0,
    };
    // windows are additive: a host that could not list them (old tmux, config off)
    // simply has none, and the client falls back to the plain chip
    if (WINDOWS_ENABLED) {
      const wl = winRows.get(name);
      if (wl) out.windows = wl;
    }
    return out;
  });
  // prune this host's cached panes that no longer exist (scoped to the host's map)
  const hostMap = piLastCache.get(host.name);
  if (hostMap) {
    for (const k of hostMap.keys())
      if (!seenCache.has(k)) hostMap.delete(k);
    if (hostMap.size === 0) piLastCache.delete(host.name); // hygiene: bounded by host count
  }
  // same for the cached pane captures
  if (capMap) {
    for (const k of capMap.keys())
      if (!seenCaps.has(k)) capMap.delete(k);
    if (capMap.size === 0) capCache.delete(host.name);
  }
  // host connection state: ok / slow (>2 s to answer, or timed out) / offline
  const state = elapsed > SLOW_MS ? 'slow' : 'ok';
  log.debug('poll', 'host polled', { host: host.name, state, ms: elapsed, sessions: sessions.length });
  return { name: host.name, state, sessions };
}

// ---------- poller: ONE refresh per POLL_MS for ALL clients (in-flight deduped) ----------
// Previously every browser tab's poll spawned its own tmux/ssh work; now the work scales
// with the host count, and GET /api/sessions serves the cache instantly — a dead host no
// longer blocks the response (last-known state is served instead).
// The poller only runs while someone is actually looking: a live WS connection, or a
// /api/sessions GET within CLIENT_IDLE_MS. With zero clients the interval skips the
// per-host sh/ssh work entirely; the first arriving client triggers an immediate poll.
let wsClients = 0;
let lastSessionsGet = 0;
const CLIENT_IDLE_MS = 10 * 1000;
const hasClients = () => wsClients > 0 || Date.now() - lastSessionsGet < CLIENT_IDLE_MS;
let hostsCache = null;    // { hosts: [ { at, name, state, sessions, ...} ], configError } — per-host `at`
let hostsInflight = null; // shared promise while a poll is running
const invalidatedHosts = new Set();
const hostBackoff = new Map(); // hostName → nextRetryAt (ms epoch): offline hosts retry at most once per OFFLINE_RETRY_MS
// Full cache reset (the host LIST itself may have changed): also drop the offline
// backoff — the edit may have fixed the very host that was backing off
function resetHostCache() { hostsCache = null; hostBackoff.clear(); }
// The per-host caches (pane captures, pi last-line, invalidation/backoff marks) used to be
// pruned only INSIDE listHostSessions — i.e. only for hosts still in the config — so
// removing a host stranded its captures and pi lines for the life of the process. Prune
// against the current host list on every poll: O(cached hosts), not O(sessions).
function pruneHostCaches(wanted) {
  const keep = new Set(wanted.map((h) => h.name));
  for (const m of [capCache, piLastCache]) {
    for (const name of m.keys()) if (!keep.has(name)) m.delete(name);
  }
  for (const name of invalidatedHosts) if (!keep.has(name)) invalidatedHosts.delete(name);
  for (const name of hostBackoff.keys()) if (!keep.has(name)) hostBackoff.delete(name);
}
function refreshHosts(force = false) {
  if (hostsInflight) return hostsInflight;
  if (!force && !hasClients()) return Promise.resolve(hostsCache ? hostsCache.hosts : null);
  const now = Date.now();
  const wanted = loadHosts();
  pruneHostCaches(wanted);
  const cached = new Map((hostsCache ? hostsCache.hosts : []).map((h) => [h.name, h]));
  // poll only the hosts whose entry is stale (or missing); fresh entries are kept.
  // Offline hosts inside their backoff window are skipped — each check costs a full
  // ConnectTimeout and a dead host stays dead for minutes
  const stale = wanted.filter((h) => {
    if (cached.has(h.name) && now - cached.get(h.name).at <= POLL_MS - 500) return false;
    const retryAt = hostBackoff.get(h.name);
    return !(retryAt && now < retryAt);
  });
  if (!stale.length) {
    if (!hostsCache) hostsCache = { hosts: [], configError }; // empty host list, first call
    // the host list may have changed by direct file edit (not via PUT, which nulls the
    // cache): a removed host would otherwise linger forever — re-merge against `wanted`
    if (hostsCache.hosts.length !== wanted.length || !wanted.every((h) => cached.has(h.name)))
      hostsCache = { hosts: wanted.map((h) => ({ ...cached.get(h.name), at: now, cmd: h.cmd })), configError };
    return Promise.resolve(hostsCache.hosts);
  }
  hostsInflight = Promise.all(stale.map(listHostSessions))
    .then((fresh) => {
      // offline hosts back off (OFFLINE_RETRY_MS); anything that answers is polled every cycle
      for (const f of fresh) {
        const prev = cached.get(f.name);
        if (f.state === 'offline') {
          hostBackoff.set(f.name, Date.now() + OFFLINE_RETRY_MS);
          if (!prev || prev.state !== 'offline') log.warn('poll', 'host went offline', { host: f.name, err: f.error });
        } else {
          hostBackoff.delete(f.name);
          if (prev && prev.state === 'offline') log.info('poll', 'host back online', { host: f.name, sessions: f.sessions.length });
        }
      }
      const freshByName = new Map(fresh.map((h) => [h.name, h]));
      const hosts = wanted.map((h) => {
        const f = freshByName.get(h.name);
        const staleAt = invalidatedHosts.has(h.name) ? 0 : now;
        invalidatedHosts.delete(h.name);
        // per-host cmd (config "cmd", e.g. pi-bolt) travels for the +New picker's
        // command-field placeholder; it is stable config data, so it never churns the
        // client's change-detection snapshot. A fresh poll strips it (listHostSessions
        // returns only {name,state,sessions}), so re-attach it from `wanted`.
        return { ...(f ? { ...f, at: staleAt } : cached.get(h.name)), cmd: h.cmd };
      });
      hostsCache = { hosts, configError };
      return hosts;
    })
    .finally(() => { hostsInflight = null; });
  return hostsInflight;
}
// Mark ONE host's cache entry stale (at: 0) so the next poll re-fetches just that
// host; the others keep their fresh data. If a poll is in flight, ensure its completion
// does not overwrite the invalidation.
function invalidateHost(name) {
  invalidatedHosts.add(name);
  hostBackoff.delete(name); // a deliberate invalidation (toggle/rename/kill) re-checks immediately
  if (hostsCache) hostsCache.hosts = hostsCache.hosts.map((h) => (h.name === name ? { ...h, at: 0 } : h));
}

// Serialised GET /api/sessions body. hostsCache is REPLACED wholesale by every poll, so
// its object identity is a natural generation key: every tab polling inside one poll
// cycle then costs ONE stringify + N × 304 instead of N × (map + stringify + full body)
// (measured body: 11 / 56 / 147 KB at 9 / 29 / 69 sessions, per client, every poll).
let sessionsPayload = null; // { snap, polling, base, etag }
function sessionsPayloadFor(snap, polling) {
  if (!sessionsPayload || sessionsPayload.snap !== snap || sessionsPayload.polling !== polling) {
    // strip the internal per-host `at` (would churn the client's change-detection snapshot)
    const base = JSON.stringify({ hosts: snap.hosts.map(({ at, ...h }) => h), pi: PI_CMD, cmdPresets: cmdPresets(), pollMs: POLL_MS, configError: snap.configError, polling });
    sessionsPayload = { snap, polling, base, etag: `"${crypto.createHash('sha1').update(base).digest('base64url').slice(0, 22)}"` };
  }
  return sessionsPayload;
}
setInterval(() => { refreshHosts().catch((e) => log.error('poll', 'refresh failed', { err: String((e && e.stack) || e) })); }, POLL_MS).unref();
// prewarm: poll once at startup (force: no client is connected yet) so the first
// page load after a restart gets an instant response instead of blocking on a full
// cold poll (SSH handshakes + the offline hosts' ConnectTimeout)
refreshHosts(true).catch((e) => log.error('poll', 'prewarm failed', { err: String((e && e.stack) || e) }));

// ---------- tls: self-signed cert on first run (or user-provided via config) ----------
function ensureCert() {
  if (!TLS) return;
  if (fs.existsSync(CERT) && fs.existsSync(KEY)) return;
  fs.mkdirSync(path.dirname(CERT), { recursive: true });
  // SAN: localhost + every IPv4 address of this box, so the cert is valid for LAN access too
  const ips = new Set(['127.0.0.1']);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) ips.add(i.address);
  const san = ['DNS:localhost', ...[...ips].map((ip) => 'IP:' + ip)].join(',');
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', KEY, '-out', CERT, '-days', '3650', '-nodes',
      '-subj', '/CN=tmux-webhub', '-addext', `subjectAltName=${san}`,
    ], { stdio: 'pipe' });
  } catch (e) {
    log.error('cert', `could not generate the TLS cert with openssl (${e.message || e})`);
    console.error('Install openssl, or provide your own cert/key paths in config.json (or set "tls": false).');
    process.exit(1);
  }
  log.info('cert', `generated self-signed cert (10y, SAN: ${san}) → ${CERT}`);
}

// ---------- auth: shared token → HttpOnly cookie (WS: cookie or ?token=) ----------
// With a TOTP secret enrolled, the raw token no longer grants access on its own:
// login (token + 6-digit code) issues a random session cookie instead, and the raw
// token (cookie or ?token=) is rejected — otherwise the code step could be bypassed
// by presenting the token directly.
const COOKIE = 'pc_token';
// match the one cookie we care for anywhere in the header: at the start or after a ';'
// + optional whitespace (mirrors the old split/trim + startsWith), capturing its value.
const COOKIE_RE = new RegExp('(?:^|;)\\s*' + COOKIE + '=([^;]*)');
function validToken(t) {
  if (!token() || !t) return false;
  const a = Buffer.from(String(t));
  const b = Buffer.from(token());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function cookieOf(req) {
  const m = (req.headers.cookie || '').match(COOKIE_RE);
  if (!m) return null;
  // m[1] is the captured value; a malformed percent-encoding (e.g. "pc_token=%") would
  // throw URIError — uncaught on the WS path that is an unauthenticated crash (one
  // request kills the server)
  try { return decodeURIComponent(m[1]); } catch { return null; }
}
// ---------- TOTP (RFC 6238): HMAC-SHA1, 6 digits, 30 s period, ±1 step window ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(s) {
  s = String(s || '').toUpperCase().replace(/[\s=]/g, '');
  if (!s || !/^[A-Z2-7]+$/.test(s)) return null;
  const rem = s.length % 8;
  if (rem === 1 || rem === 3 || rem === 6) return null;
  let bits = 0, value = 0;
  const out = [];
  for (const c of s) {
    value = (value << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpCode(secret, step) {
  const key = b32decode(secret);
  if (!key) return null;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const code = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(code % 1000000).padStart(6, '0');
}
function validTotp(secret, code) {
  if (!secret || !/^\d{6}$/.test(String(code || ''))) return false;
  const step = Math.floor(Date.now() / 30000);
  const c = String(code);
  for (const s of [step - 1, step, step + 1]) {
    const t = totpCode(secret, s);
    if (t && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(c))) return true;
  }
  return false;
}
function genTotpSecret() {
  // 20 random bytes → 32 base32 chars (160 bits of entropy)
  let bits = 0, value = 0, out = '';
  for (const b of crypto.randomBytes(20)) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 0x1f]; bits -= 5; }
  }
  return out;
}
// The enrolled secret lives in config.json ("totp") and is LIVE (enroll/disable
// write it without a restart): stat-gated like the host list, so per-request cost
// is zero until the file's mtime changes.
let totpCache = { mtimeNs: null, secret: null, statAt: 0 };
function totpSecret() {
  const now = Date.now();
  // time-gate the statSync like token()/loadHosts (totpSecret() runs on every request
  // in 2FA mode): a null secret is NEVER gated — a secret added by a direct file edit
  // must be noticed at once (raw-token auth has to stop immediately), mirroring
  // token()'s "empty value is never gated" rule.
  if (totpCache.secret !== null && now - totpCache.statAt < CFG_STAT_GATE_MS) return totpCache.secret;
  totpCache.statAt = now;
  try {
    const mtimeNs = fs.statSync(CONFIG_FILE, { bigint: true }).mtimeNs;
    if (totpCache.mtimeNs !== mtimeNs) {
      const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      // validate: an invalid/placeholder secret counts as "not enrolled" (never lock
      // the user out — with twoFA:"required" the login page will offer enrollment)
      let secret = null;
      if (typeof c.totp === 'string' && c.totp.length >= 16 && c.totp.length <= 64 && b32decode(c.totp)) secret = c.totp;
      totpCache = { mtimeNs, secret, statAt: now };
    }
  } catch { /* unreadable → keep the last good value */ }
  return totpCache.secret;
}
function setTotpSecretInConfig(secret) {
  const cfg = readConfig(false);
  if (secret) cfg.totp = secret; else delete cfg.totp;
  const werr = writeConfigAtomic(cfg);
  if (werr) return werr;
  totpCache.mtimeNs = null; totpCache.statAt = 0; // our own write: don't wait out the stat gate
  return null;
}
// ---------- 2FA sessions: random cookie → in-memory map (30 days) ----------
const SESSION_TTL_MS = 2592000 * 1000; // 30 days — same lifetime as the old raw-token cookie
const sessions = new Map(); // session id → expiry (ms)
function sessionCookie(id) {
  return `${COOKIE}=${id}; HttpOnly${COOKIE_SECURE}; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`;
}
function newSession() {
  const now = Date.now();
  for (const [k, v] of sessions) if (v < now) sessions.delete(k); // bound the map
  const id = crypto.randomBytes(32).toString('hex');
  sessions.set(id, now + SESSION_TTL_MS);
  return id;
}
function sessionOf(req) {
  const v = cookieOf(req);
  if (!v) return null;
  const exp = sessions.get(v);
  if (!exp) return null;
  if (exp < Date.now()) { sessions.delete(v); return null; }
  return v;
}
function authed(req) {
  if (!token()) return true; // no token configured → open (dev mode)
  if (sessionOf(req)) return true; // 2FA session cookie
  // raw-token cookie: valid while 2FA is off, or while no TOTP secret is enrolled.
  // A lingering secret with 2FA set to "off" must NOT block login (the mode wins).
  const rawOk = TWOFA === null || totpSecret() === null;
  if (rawOk && validToken(cookieOf(req))) return true;
  // Authorization: Bearer header (non-browser clients). Gated EXACTLY like the raw
  // cookie above: once a TOTP secret is enrolled the bare token must not grant
  // access anywhere — an ungated Bearer path was a 2FA bypass (token leaked via
  // ?token= in proxy logs, a shoulder-surfed curl, a copied config.json → full API
  // + terminal without the code). With 2FA enrolled, non-browser clients log in
  // (POST /login, token + code) and use the session cookie.
  const auth = req.headers.authorization || '';
  if (rawOk && auth.startsWith('Bearer ') && validToken(auth.slice(7))) return true;
  return false;
}
// brute-force guard: 5 failed logins / 15 min per source IP
const loginFails = new Map();
function tooManyLogins(ip) {
  const now = Date.now();
  let e = loginFails.get(ip);
  if (!e || now > e.resetAt) e = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
  loginFails.set(ip, e);
  return e.count >= 5;
}
function recordLoginFail(ip) { const e = loginFails.get(ip); if (e) e.count++; }
// keep the map bounded: drop entries whose window has expired
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of loginFails) if (now > v.resetAt) loginFails.delete(k);
}, LOGIN_WINDOW_MS).unref();

// ---------- CSRF: synchronizer token for config writes ----------
// PUT /api/config can rewrite the access token, 2FA/totp (i.e. disable two-factor),
// TLS and the whole host list — one high-privilege action. The SameSite=Lax cookie
// plus the application/json Content-Type gate are not enough against a crafted request,
// so every GET /api/config issues a fresh one-use token, stored server-side and bound
// to the caller's session; the PUT must echo it back. A cross-origin attacker can't
// read the token (it comes back in a same-origin JSON body, behind the HttpOnly auth
// cookie), so a forged write can't carry a valid value. Non-browser/API callers that
// don't go through the GET simply can't write config.
const CSRF_TTL_MS = 10 * 60 * 1000; // match the login page enrollment window
const csrfTokens = new Map(); // token → { session, exp }
function genCsrfToken(session) {
  const now = Date.now();
  for (const [k, v] of csrfTokens) if (v.exp < now) csrfTokens.delete(k);
  const token = crypto.randomBytes(32).toString('hex');
  csrfTokens.set(token, { session, exp: now + CSRF_TTL_MS });
  return token;
}
function consumeCsrfToken(token, session) {
  if (typeof token !== 'string') return false;
  const e = csrfTokens.get(token);
  if (!e || e.exp < Date.now()) { csrfTokens.delete(token); return false; }
  // bound to the session that fetched it (sessionOf is null in dev/no-2FA mode)
  if (e.session && session && e.session !== session) return false;
  csrfTokens.delete(token); // one-time use
  return true;
}

// ---------- http api + static files ----------
function readBody(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) { req.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

// read + parse a JSON request body. Replies 400 itself and returns `undefined` when the
// body is missing (`bad request body`) or unparseable (`invalid JSON`), so callers write
// `const parsed = await jsonBody(req, send); if (parsed === undefined) return;`.
// `detail` keeps handleApiConfig's richer "invalid JSON: <parser message>" reply.
// `emptyAsObject` is for the endpoints whose body is optional: an empty/absent body
// means "no options" (`{}`) instead of a 400, so handleNewWindow and
// handleSelectWindow keep answering `invalid JSON` for a body that IS there but is
// not JSON.
async function jsonBody(req, send, { detail = false, emptyAsObject = false } = {}) {
  const body = await readBody(req);
  if (!body) {
    if (emptyAsObject) return {};
    send(400, { error: 'bad request body' });
    return undefined;
  }
  try {
    const parsed = JSON.parse(body);
    // `|| {}` for the optional-body endpoints: a JSON `null`/`0`/`""` body means
    // "no options" too, exactly as the hand-rolled `JSON.parse(body) || {}` did.
    return emptyAsObject ? (parsed || {}) : parsed;
  } catch (e) {
    send(400, { error: detail ? 'invalid JSON: ' + e.message : 'invalid JSON' });
    return undefined;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};
// in-memory static buffer cache: non-vendor files are no-cache, so every load used to
// stat + read from disk; now the disk read happens only when size/mtime changed
const staticCache = new Map(); // full path → { size, mtimeMs, buffer, etag, type, br, gz }

ensureCert();
let tlsOpts = {};
if (TLS) {
  try {
    // Pin minVersion explicitly (Node already defaults to TLSv1.2+, but be
    // defense-in-depth so a future Node default change can't silently weaken it).
    tlsOpts = { cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY), minVersion: 'TLSv1.2' };
  } catch (e) {
    console.error(`tmux-webhub: cannot read TLS cert/key (${e.message}).\nFix the cert/key paths in config.json (or set "tls": false).`);
    process.exit(1);
  }
}
// ---------- http routes ----------
// pending enrollment: onboarding generates a secret, returns it (→ QR), and holds it
// here until the user confirms with a code. Single slot, 10-min TTL — starting it
// already required the token, so it can only ever enroll the person logging in.
const ENROLL_TTL_MS = 10 * 60 * 1000;
let pendingEnroll = null; // { secret, at }
function otpauthUrl(secret, req) {
  const host = (req.headers.host || 'tmux-webhub').split(':')[0];
  const q = new URLSearchParams({ secret, issuer: 'tmux-webhub', algorithm: 'SHA1', digits: '6', period: '30' });
  return `otpauth://totp/tmux-webhub:${host}?${q.toString()}`;
}
async function handleLogin(req, res, url, send, ip) {
  if (!token()) return send(400, { error: 'token auth is not configured' });
  if (tooManyLogins(ip)) { log.warn('auth', 'login rate-limited', { ip }); return send(429, { error: 'too many failed attempts, try again in 15 min' }); }
  const body = await readBody(req);
  let j = {};
  try { j = JSON.parse(body || '{}') || {}; } catch {}
  if (!validToken(j.token)) {
    recordLoginFail(ip);
    log.warn('auth', 'login failed: wrong token', { ip });
    return send(401, { error: 'wrong token' });
  }
  const secret = totpSecret();
  // 1. onboarding in flight: confirm the code against the pending secret, then enroll
  if (pendingEnroll && Date.now() - pendingEnroll.at < ENROLL_TTL_MS) {
    if (!j.code) {
      // token resubmitted without a code (e.g. the user went back) → restart enrollment
      pendingEnroll = { secret: genTotpSecret(), at: Date.now() };
      loginFails.delete(ip);
      return send(200, { next: 'enroll', secret: pendingEnroll.secret, otpauthUrl: otpauthUrl(pendingEnroll.secret, req) });
    }
    if (!validTotp(pendingEnroll.secret, j.code)) {
      recordLoginFail(ip);
      log.warn('auth', 'login failed: wrong TOTP code (enrollment)', { ip });
      return send(401, { error: 'wrong code' });
    }
    const werr = setTotpSecretInConfig(pendingEnroll.secret);
    if (werr) return send(500, { error: 'cannot save secret: ' + werr });
    pendingEnroll = null;
    loginFails.delete(ip);
    log.info('auth', 'TOTP enrolled, login ok', { ip });
    return send(200, { ok: true }, { 'Set-Cookie': sessionCookie(newSession()) });
  }
  pendingEnroll = null; // expired or consumed
  // 2. enrolled AND 2FA in effect: the code is mandatory (the raw token alone no
  // opens the door). A secret lingering after 2FA was set to "off" must NOT force a
  // code — the mode wins, so gate this on TWOFA !== null.
  if (secret && TWOFA !== null) {
    if (!j.code) {
      // token valid but no code entered yet → tell the client to show the code step
      return send(200, { next: 'verify' });
    }
    if (!validTotp(secret, j.code)) {
      recordLoginFail(ip);
      log.warn('auth', 'login failed: wrong TOTP code', { ip });
      return send(401, { error: 'wrong code' });
    }
    loginFails.delete(ip);
    log.info('auth', 'login ok (2FA)', { ip });
    return send(200, { ok: true }, { 'Set-Cookie': sessionCookie(newSession()) });
  }
  // 3. not enrolled: "required" forces onboarding now; "optional" offers it (enroll flag)
  if (TWOFA === 'required' || (TWOFA === 'optional' && j.enroll)) {
    pendingEnroll = { secret: genTotpSecret(), at: Date.now() };
    loginFails.delete(ip);
    return send(200, { next: 'enroll', secret: pendingEnroll.secret, otpauthUrl: otpauthUrl(pendingEnroll.secret, req) });
  }
  // 4. no 2FA in effect: as before. With a mode set the cookie is a session id (the
  //    raw token stops circulating); without one it stays the raw token.
  loginFails.delete(ip);
  log.info('auth', 'login ok', { ip });
  return send(200, { ok: true }, {
    'Set-Cookie': TWOFA ? sessionCookie(newSession()) : `${COOKIE}=${encodeURIComponent(token())}; HttpOnly${COOKIE_SECURE}; SameSite=Lax; Path=/; Max-Age=2592000`,
  });
}

// GET /api/totp/status — public (the login page needs it before auth); reveals only
// the mode + whether a secret is enrolled, nothing secret.
function handleTotpStatus(res, send) {
  return send(200, { mode: TWOFA, enrolled: totpSecret() !== null });
}

// GET /api/net-interfaces → { addresses: [...] } (authed). The settings bind-address
// field offers these as suggestions (the client prepends 0.0.0.0). Computed here because
// the browser has no access to the server's network interfaces.
function localAddresses() {
  const out = new Set();
  let ifaces;
  try { ifaces = os.networkInterfaces(); } catch { return []; }
  for (const name of Object.keys(ifaces || {})) {
    for (const info of ifaces[name] || []) {
      if (info.internal) continue; // skip loopback (127.0.0.1 / ::1)
      const fam = info.family;
      if (fam !== 'IPv4' && fam !== 'IPv6') continue;
      out.add(info.address);
    }
  }
  return [...out].sort();
}

function handleNetInterfaces(res, send) {
  return send(200, { addresses: localAddresses() });
}

// POST /api/totp/disable {code} — authed; the code proves the phone is in hand.
async function handleTotpDisable(req, res, send) {
  if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
  let j = {};
  try { j = JSON.parse((await readBody(req)) || '{}') || {}; } catch {}
  const secret = totpSecret();
  if (!secret) return send(400, { error: 'two-factor is not enrolled' });
  if (!validTotp(secret, j.code)) return send(401, { error: 'wrong code' });
  const werr = setTotpSecretInConfig(null);
  if (werr) return send(500, { error: 'cannot save config: ' + werr });
  return send(200, { ok: true });
}

function handleLogout(req, res, send) {
  const v = cookieOf(req);
  if (v) sessions.delete(v);
  return send(200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; HttpOnly${COOKIE_SECURE}; SameSite=Lax; Path=/; Max-Age=0` });
}

// Session-creation script (runs on the host). ~ is expanded on the HOST side:
// tmux 3.8 does not expand tildes in -c and silently falls back to its default
// directory. name is NAME_RE-validated; cmd/dir travel as ARGV elements
// (sh -c 'script' sh <name> <cmd> <dir>), never embedded in the script.
const NEW_SH = `d=$3
case $d in
  "~") d=$HOME ;;
  "~"/*) d=$HOME/\${d#"~/"} ;;
  /*) [ -d "$d" ] || { echo "not a directory: $d" >&2; exit 1; } ;;
esac
tmux new-session -d -s "$1" -c "$d" "$2"`;

async function handleApiSessions(req, res, url, send) {
  if (req.method === 'GET') {
    lastSessionsGet = Date.now(); // this request IS a client → allow the poll below
    const hostsCacheAtRequest = !!hostsCache; // captured BEFORE the race: is this a placeholder response?
    // serve the cache instantly; only block when there is nothing to serve yet
    // (first load before the startup prewarm finished). Stale entries refresh in the
    // background — the client's next poll (5 s) picks up the fresh data, so a slow
    // host (offline ConnectTimeout, cold SSH handshake) never holds up the page.
    // The first block is CAPPED (FIRST_POLL_CAP_MS): after it, serve whatever is
    // cached (maybe nothing) with polling:true — the poll keeps running in the
    // background (hostsInflight) and the client's next poll gets the real data.
    if (!hostsCache) await Promise.race([refreshHosts(), new Promise((res) => setTimeout(res, FIRST_POLL_CAP_MS).unref())]);
    else refreshHosts().catch(() => {});
    const snap = hostsCache || { hosts: [], configError: null };
    // polling: true ONLY when this response is a placeholder (the cache was empty when
    // the request started and the first poll is still running). A background refresh
    // overlapping a normal request must NOT set it — the data served is the real cache.
    const polling = !hostsCacheAtRequest && hostsInflight !== null;
    const p = sessionsPayloadFor(snap, polling);
    // The validator covers the cached payload, which deliberately EXCLUDES `net`: its 1 Hz
    // sparkline history would churn the ETag every second and defeat the 304. When
    // netDisplay is off (the body then has no `net` at all) a quiet dashboard answers 304.
    if (!NET_DISPLAY && req.headers['if-none-match'] === p.etag) {
      res.writeHead(304, { ETag: p.etag, ...SEC_HEADERS });
      return res.end();
    }
    // netDisplay on → the body really does change every second, so emit a fresh 200 and
    // splice the net block onto the cached string (no re-stringify of the hosts tree)
    const body = NET_DISPLAY ? p.base.slice(0, -1) + ',"net":' + JSON.stringify(netRate()) + '}' : p.base;
    // no-cache: always revalidate, so a heuristic browser cache can never serve a stale
    // dashboard between polls (the 304 above makes that revalidation free)
    return send(200, body, NET_DISPLAY ? { 'Cache-Control': 'no-cache' } : { ETag: p.etag, 'Cache-Control': 'no-cache' });
  }
  if (req.method === 'POST') {
    const parsed = await jsonBody(req, send);
    if (parsed === undefined) return;
    const host = hostByName(String(parsed.host || 'localhost'));
    const name = String(parsed.name || '');
    if (!host) return send(400, { error: 'unknown host' });
    if (!NAME_RE.test(name)) return send(400, { error: 'bad session name: start with letter/digit, then letters, digits, . _ -' });
    const dir = (typeof parsed.cwd === 'string' && parsed.cwd.trim()) ? parsed.cwd.trim() : '~';
    // command: picker choice (explicit) → per-host config override (e.g. pi-bolt) → PI_CMD.
    // It travels as an ARGV element (sh -c 'script' sh <name> <cmd> <dir>), never
    // embedded in the script, so no quoting can break out of NEW_SH.
    let cmd = (typeof host.cmd === 'string' && host.cmd.trim()) ? host.cmd.trim() : PI_CMD;
    if (typeof parsed.cmd === 'string' && parsed.cmd.trim()) {
      const c = parsed.cmd.trim();
      if (c.length > 512) return send(400, { error: 'command too long (max 512)' });
      if (/[\r\n]/.test(c)) return send(400, { error: 'command: no newlines' });
      cmd = c;
    }
    const r = await runOn(host, ['sh', '-c', NEW_SH, 'sh', name, cmd, dir], 8000);
    if (!r.ok) return send(400, { error: tmuxErr(r) });
    // invalidate ONLY this host's entry: the client's immediate GET re-polls it, while
    // the other hosts keep their <3.5 s-old data
    invalidateHost(host.name);
    return send(200, { ok: true, host: host.name, name });
  }
  return send(405, { error: 'method not allowed' });
}

// POST /api/sessions/rename {host, from, to} — tmux rename-session. Attached clients
// follow the session (not its name), so an open terminal keeps working after a rename.
async function handleApiRename(req, res, send) {
  if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
  const parsed = await jsonBody(req, send);
  if (parsed === undefined) return;
  const host = hostByName(String(parsed.host || 'localhost'));
  const from = String(parsed.from || '');
  const to = String(parsed.to || '');
  if (!host) return send(400, { error: 'unknown host' });
  if (!NAME_RE.test(from)) return send(400, { error: 'bad session name' });
  if (!NAME_RE.test(to)) return send(400, { error: 'bad new name: start with letter/digit, then letters, digits, . _ -' });
  if (from === to) return send(200, { ok: true, host: host.name, from, to }); // no-op
  const r = await runOn(host, ['tmux', 'rename-session', '-t', from, to], 6000);
  if (!r.ok) return send(400, { error: tmuxErr(r) });
  invalidateHost(host.name);
  return send(200, { ok: true, host: host.name, from, to });
}

// ---------- config editing: GET redacted file, PUT validated JSON (atomic write) ----------
// Hosts/cmd edits hot-reload (loadHosts checks mtime) and invalidate the poll cache so the
// next GET /api/sessions sees them. port/tls/cert/key are read at startup → restart
// (the token is hot-reloaded too — see token()).
// The live token is never sent to the browser: GET redacts it to REDACTED, and a PUT that
// leaves it redacted restores the on-disk value (so editing other fields doesn't wipe it).
const REDACTED = '__REDACTED__';
async function handleApiConfig(req, res, send) {
  if (req.method === 'GET') {
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (typeof cfg.token === 'string' && cfg.token) cfg.token = REDACTED;
      if (typeof cfg.totp === 'string' && cfg.totp) cfg.totp = REDACTED;
      // issue a one-use CSRF token bound to this session; the PUT must echo it back
      return send(200, { raw: JSON.stringify(cfg, null, 2) + '\n', path: CONFIG_FILE, csrf: genCsrfToken(sessionOf(req)) });
    } catch (e) {
      return send(500, { error: 'cannot read config: ' + e.message });
    }
  }
  if (req.method === 'PUT') {
    const parsed = await jsonBody(req, send, { detail: true });
    if (parsed === undefined) return;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return send(400, { error: 'config must be a JSON object' });
    // Validate port
    if (parsed.port !== undefined) {
      if (!Number.isInteger(parsed.port) || parsed.port < 0 || parsed.port > 65535) {
        return send(400, { error: 'port must be an integer between 0 and 65535' });
      }
    }
    // Validate host (bind address)
    if (parsed.host !== undefined) {
      if (typeof parsed.host !== 'string' || !parsed.host.trim()) {
        return send(400, { error: 'host must be a non-empty string' });
      }
      // Basic IP address or hostname validation
      if (!/^[a-zA-Z0-9._:-]+$/.test(parsed.host.trim())) {
        return send(400, { error: 'host contains invalid characters' });
      }
    }
    // Validate pollMs — same bounds as the startup clamp (1000–60000), so a saved
    // value can never be silently clamped on the next start
    if (parsed.pollMs !== undefined) {
      if (!Number.isInteger(parsed.pollMs) || parsed.pollMs < 1000 || parsed.pollMs > 60000) {
        return send(400, { error: 'pollMs must be an integer between 1000 and 60000' });
      }
    }
    // Validate tls
    if (parsed.tls !== undefined && typeof parsed.tls !== 'boolean') {
      return send(400, { error: 'tls must be a boolean' });
    }
    // Validate cert and key paths
    if (parsed.cert !== undefined && (typeof parsed.cert !== 'string' || !parsed.cert.trim())) {
      return send(400, { error: 'cert must be a non-empty string' });
    }
    if (parsed.key !== undefined && (typeof parsed.key !== 'string' || !parsed.key.trim())) {
      return send(400, { error: 'key must be a non-empty string' });
    }
    // Validate hosts array
    if (parsed.hosts !== undefined) {
      if (!Array.isArray(parsed.hosts)) {
        return send(400, { error: 'hosts must be an array' });
      }
      for (const h of parsed.hosts) {
        if (typeof h !== 'object' || h === null) {
          return send(400, { error: 'each host must be an object' });
        }
        if (typeof h.name !== 'string' || !h.name.trim()) {
          return send(400, { error: 'each host must have a non-empty name' });
        }
        if (!NAME_RE.test(h.name.trim())) {
          return send(400, { error: `invalid host name: ${h.name}` });
        }
        if (h.ssh !== undefined && (typeof h.ssh !== 'string' || !h.ssh.trim())) {
          return send(400, { error: 'host ssh must be a non-empty string' });
        }
        if (h.cmd !== undefined && (typeof h.cmd !== 'string' || !h.cmd.trim())) {
          return send(400, { error: 'host cmd must be a non-empty string' });
        }
      }
    }
    // Validate cmdPresets (the +New modal's icon chips): same shape the reader accepts
    if (parsed.cmdPresets !== undefined) {
      if (!Array.isArray(parsed.cmdPresets) || parsed.cmdPresets.length > MAX_PRESETS) {
        return send(400, { error: `cmdPresets must be an array of at most ${MAX_PRESETS} entries` });
      }
      for (const p of parsed.cmdPresets) {
        if (!p || typeof p !== 'object' || Array.isArray(p)) return send(400, { error: 'each cmdPresets entry must be an object' });
        if (typeof p.cmd !== 'string' || !p.cmd.trim()) return send(400, { error: 'each cmdPresets entry needs a non-empty cmd' });
        if (p.cmd.length > 512) return send(400, { error: 'cmdPresets cmd too long (max 512)' });
        if (/[\r\n]/.test(p.cmd)) return send(400, { error: 'cmdPresets cmd: no newlines' });
        if (p.label !== undefined && typeof p.label !== 'string') return send(400, { error: 'cmdPresets label must be a string' });
        if (p.icon !== undefined && typeof p.icon !== 'string') return send(400, { error: 'cmdPresets icon must be a string' });
      }
    }
    if (parsed.twoFA !== undefined && parsed.twoFA !== 'required' && parsed.twoFA !== 'optional')
      return send(400, { error: 'twoFA must be "required" or "optional"' });
    if (parsed.totp !== undefined && parsed.totp !== REDACTED && (typeof parsed.totp !== 'string' || !/^[A-Za-z2-7\s=]{16,64}$/.test(parsed.totp) || !b32decode(parsed.totp)))
      return send(400, { error: 'totp must be a base32 secret (16–64 chars)' });
    // CSRF: this PUT can rewrite the token, 2FA/totp (disable 2FA), tls and hosts —
    // require the one-use synchronizer token from the matching GET /api/config, bound
    // to this session. Without it the write is refused (403), not silently applied.
    if (!consumeCsrfToken(parsed.csrf, sessionOf(req))) {
      return send(403, { error: 'invalid or expired CSRF token — reopen the settings to save again' });
    }
    // a redacted token means "unchanged" → restore the live one so saving other
    // fields doesn't wipe it (the user can still set a new value by replacing it)
    if (parsed.token === REDACTED) {
      let cur;
      try { cur = readConfig(false).token; } catch { cur = undefined; }
      if (typeof cur === 'string' && cur) parsed.token = cur; else delete parsed.token;
    }
    if (parsed.totp === REDACTED) {
      let cur;
      try { cur = readConfig(false).totp; } catch { cur = undefined; }
      if (typeof cur === 'string' && cur) parsed.totp = cur; else delete parsed.totp;
    }
    if (!(await saveConfig(parsed, send))) return;
    log.info('config', 'config updated via API', { keys: Object.keys(parsed).join(',') });
    configTouched(); // don't wait out the loadHosts stat gate
    resetHostCache(); // the host LIST itself may have changed (added/removed/renamed) → full re-poll
    return send(200, { ok: true });
  }
  return send(405, { error: 'method not allowed' });
}

// Send a batch of keys to a session's active pane, one `tmux send-keys` per key,
// in order. One invocation per key because tmux's -l flag applies to ALL following
// args, so a single call mixing literal and named keys would corrupt the sequence
// (~5 ms each with a warm ControlMaster). Stops at the first failure and reports
// which key it was. Shared by the REST send-keys endpoint and the WS send-keys
// message (the WS path is fire-and-forget and logs rather than returning the error).
async function sendKeysToSession(host, name, keys) {
  for (const k of keys) {
    const r = await runOn(host, ['tmux', 'send-keys', '-t', name, ...keyToArgv(k)], 3000);
    if (!r.ok) {
      return { ok: false, failedKey: k, error: lastLine(r.stderr || r.stdout) || (r.timeout ? 'timed out' : 'unknown') };
    }
  }
  return { ok: true };
}

// POST /api/sessions/:host/:name/send-keys — send keys to a session
async function handleSendKeys(req, res, host, name, send) {
  if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
  const parsed = await jsonBody(req, send);
  if (parsed === undefined) return;
  const keys = parsed.keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 8) {
    return send(400, { error: 'keys must be an array of 1-8 key names' });
  }
  if (!keys.every((k) => typeof k === 'string' && keyToArgv(k) !== null)) {
    return send(400, { error: 'invalid key name(s)' });
  }
  // Send keys sequentially to preserve order (stops at the first failure)
  const r = await sendKeysToSession(host, name, keys);
  if (!r.ok) {
    return send(500, { error: `failed to send key ${r.failedKey}: ${r.error}` });
  }
  return send(200, { ok: true, host: host.name, name, keys });
}

// POST /api/sessions/:host/:name/resize — resize the terminal
async function handleResizeSession(req, res, host, name, send) {
  if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
  const parsed = await jsonBody(req, send);
  if (parsed === undefined) return;
  const cols = parsed.cols;
  const rows = parsed.rows;
  if (!Number.isInteger(cols) || cols < 2 || cols > 1000) {
    return send(400, { error: 'cols must be an integer between 2 and 1000' });
  }
  if (!Number.isInteger(rows) || rows < 2 || rows > 500) {
    return send(400, { error: 'rows must be an integer between 2 and 500' });
  }
  const r = await runOn(host, ['tmux', 'resize-window', '-t', name, '-x', String(cols), '-y', String(rows)], 6000);
  if (!r.ok) {
    return send(500, { error: tmuxErr(r) });
  }
  return send(200, { ok: true, host: host.name, name, cols, rows });
}

// POST /api/sessions/:host/:name/windows — create a window in the session.
// The model used to stop at the session: a multi-window session was one opaque chip
// and C-b n had to be typed blind. Body: { name?: "build" } — tmux derives a name
// when absent and allows duplicates (the index is the identity), so any error here
// is a real one and is passed straight through.
async function handleNewWindow(req, res, host, name, send) {
  if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
  const b = await jsonBody(req, send, { emptyAsObject: true });
  if (b === undefined) return;
  const wname = typeof b.name === 'string' ? b.name.trim() : '';
  if (wname && !/^[^\t\n\r]{1,64}$/.test(wname)) return send(400, { error: 'bad window name' });
  // '=name:' pins the exact session (a bare name is a prefix match in tmux)
  const args = ['tmux', 'new-window', '-t', '=' + name + ':', '-P', '-F', '#{window_index}'];
  if (wname) args.push('-n', wname);
  const r = await runOn(host, args, CMD_TIMEOUT_MS);
  if (!r.ok) {
    const msg = tmuxErr(r);
    if (TMUX_NO_SESSION.test(msg)) return send(404, { error: 'session not found' });
    return send(r.timeout ? 504 : 502, { error: msg });
  }
  invalidateHost(host.name); // next poll carries the new window
  return send(200, { ok: true, host: host.name, name, index: parseInt(String(r.stdout).trim(), 10) || null });
}

// POST /api/sessions/:host/:name/select-window { index } — make a window current.
// An attached client follows the session's active window, so the browser terminal
// repaints onto it with no reconnect: this is the "C-b n, but I can see where I am
// going" path.
async function handleSelectWindow(req, res, host, name, send) {
  if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
  const b = await jsonBody(req, send, { emptyAsObject: true });
  if (b === undefined) return;
  const idx = parseInt(b.index, 10);
  if (!Number.isFinite(idx) || idx < 0 || idx > 9999) return send(400, { error: 'bad window index' });
  const r = await runOn(host, ['tmux', 'select-window', '-t', '=' + name + ':' + idx], CMD_TIMEOUT_MS);
  if (!r.ok) {
    const msg = tmuxErr(r);
    if (TMUX_NO_WINDOW.test(msg)) return send(404, { error: 'window not found' });
    return send(r.timeout ? 504 : 502, { error: msg });
  }
  invalidateHost(host.name); // the active flag moved
  return send(200, { ok: true, host: host.name, name, index: idx });
}

// DELETE /api/sessions/:host/:name — kill a session
async function handleKillSession(req, res, host, name, send) {
  if (req.method !== 'DELETE') return send(405, { error: 'method not allowed' });
  // '=name:' pins the exact session: a bare name is a tmux PREFIX match, so killing
  // "build" would silently take down "build-2" when "build" itself is gone.
  const r = await runOn(host, ['tmux', 'kill-session', '-t', '=' + name + ':'], 6000);
  if (!r.ok) {
    const msg = tmuxErr(r);
    if (TMUX_NO_SESSION.test(msg)) return send(404, { error: 'session not found' });
    return send(500, { error: msg });
  }
  invalidateHost(host.name);
  return send(200, { ok: true, host: host.name, name });
}

// GET /api/sessions/:host/:name/capture?lines=N — read a pane WITHOUT attaching.
// Attaching is destructive to the pane's layout: it is a real `tmux attach-session`,
// so the window is resized to the browser's size and a careful TUI repaint happens.
// The dashboard's poll preview is only the last 9 lines (LIST_SH), which is enough
// for a thumbnail and useless for "what did it actually print?". capture-pane reads
// the scrollback and touches nothing — the session keeps its size, its focus and its
// running program. Read-only by construction: no pty, no tmux client attached.
async function handleCaptureSession(req, res, host, name, send, url) {
  if (req.method !== 'GET') return send(405, { error: 'method not allowed' });
  // lines = how far back into the scrollback (-S -N). Clamped: tmux would happily
  // dump the whole history_limit (up to 2,000,000 lines) into a 4 MB buffer.
  const asked = parseInt(url.searchParams.get('lines'), 10);
  const lines = Number.isFinite(asked) ? Math.min(2000, Math.max(20, asked)) : 100;
  // '=name:' pins the exact session (a bare name is a prefix match in tmux, so a
  // session called "build" would otherwise resolve "build-2")
  const r = await runOn(host, ['tmux', 'capture-pane', '-p', '-t', '=' + name + ':', '-S', '-' + lines], CMD_TIMEOUT_MS, BUF_4MB);
  if (!r.ok) {
    const msg = tmuxErr(r);
    // the session vanished between the poll and this call → 404, like GET /api/sessions/:host/:name
    if (TMUX_NO_SESSION.test(msg)) return send(404, { error: 'session not found' });
    return send(r.timeout ? 504 : 502, { error: msg });
  }
  // capture-pane -p pads every line to the pane's width with spaces; strip that
  // trailing padding (and any trailing blank lines) so the client can render the
  // text in a normal <pre> without a horizontal scrollbar full of nothing.
  const text = r.stdout.split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
  return send(200, { host: host.name, name, lines, text });
}

// GET /api/sessions/:host/:name — get session details
async function handleGetSession(req, res, host, name, send) {
  if (req.method !== 'GET') return send(405, { error: 'method not allowed' });
  await refreshHosts();
  const snap = hostsCache || { hosts: [] };
  const h = snap.hosts.find((x) => x.name === host.name);
  if (!h) return send(404, { error: 'host not found' });
  const s = (h.sessions || []).find((x) => x.name === name);
  if (!s) return send(404, { error: 'session not found' });
  return send(200, { host: host.name, ...s });
}

// POST /api/hosts — add a host
async function handleAddHost(req, res, send) {
  if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
  const parsed = await jsonBody(req, send);
  if (parsed === undefined) return;
  const name = parsed.name;
  const ssh = parsed.ssh;
  const cmd = parsed.cmd;
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    return send(400, { error: 'name must match ' + NAME_RE.source });
  }
  const sshErr = validateSshField(ssh);
  if (sshErr) return send(400, { error: sshErr });
  const cmdErr = validateCmdField(cmd);
  if (cmdErr) return send(400, { error: cmdErr });
  const cfg = await loadConfig(send);
  if (cfg === undefined) return;
  if (!cfg.hosts) cfg.hosts = [];
  if (cfg.hosts.find((h) => h.name === name)) {
    return send(400, { error: 'host already exists: ' + name });
  }
  cfg.hosts.push({ name, ssh, cmd });
  if (!(await saveConfig(cfg, send))) return;
  log.info('config', 'host added', { host: name, remote: !!ssh });
  configTouched();
  resetHostCache();
  return send(200, { ok: true, host: name });
}

// DELETE /api/hosts/:name — remove a host
async function handleRemoveHost(req, res, name, send) {
  if (req.method !== 'DELETE') return send(405, { error: 'method not allowed' });
  const cfg = await loadConfig(send);
  if (cfg === undefined) return;
  const idx = ((cfg && cfg.hosts) || []).findIndex((h) => h && h.name === name);
  if (idx === -1) return send(404, { error: 'host not found: ' + name });
  cfg.hosts.splice(idx, 1);
  if (!(await saveConfig(cfg, send))) return;
  log.info('config', 'host removed', { host: name });
  configTouched();
  resetHostCache();
  return send(200, { ok: true, host: name });
}

// PUT /api/hosts/:name — update a host
async function handleUpdateHost(req, res, name, send) {
  if (req.method !== 'PUT') return send(405, { error: 'method not allowed' });
  const parsed = await jsonBody(req, send);
  if (parsed === undefined) return;
  const cfg = await loadConfig(send);
  if (cfg === undefined) return;
  const entry = ((cfg && cfg.hosts) || []).find((h) => h && h.name === name);
  if (!entry) return send(404, { error: 'host not found: ' + name });
  if (parsed.ssh !== undefined) {
    const sshErr = validateSshField(parsed.ssh);
    if (sshErr) return send(400, { error: sshErr });
    entry.ssh = parsed.ssh;
  }
  if (parsed.cmd !== undefined) {
    const cmdErr = validateCmdField(parsed.cmd);
    if (cmdErr) return send(400, { error: cmdErr });
    entry.cmd = parsed.cmd;
  }
  if (parsed.enabled !== undefined) {
    if (parsed.enabled) delete entry.enabled; else entry.enabled = false;
  }
  if (!(await saveConfig(cfg, send))) return;
  log.info('config', 'host updated', { host: name, keys: Object.keys(parsed).join(',') });
  configTouched();
  resetHostCache();
  return send(200, { ok: true, host: name });
}

// POST /api/hosts/toggle {host} — flip the host's "enabled" flag in config.json
// (click the host badge in the UI). Absent flag = enabled, so enabling deletes the
// key to keep the file clean.
async function handleHostToggle(req, res, send) {
  if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
  let parsed;
  try { parsed = JSON.parse((await readBody(req)) || ''); } catch { return send(400, { error: 'invalid JSON' }); }
  const name = parsed && parsed.host;
  if (typeof name !== 'string' || !NAME_RE.test(name)) return send(400, { error: 'bad host name' });
  const cfg = await loadConfig(send);
  if (cfg === undefined) return;
  const entry = ((cfg && cfg.hosts) || []).find((h) => h && h.name === name);
  if (!entry) return send(404, { error: 'host not in config: ' + name });
  const enabled = entry.enabled === false; // the new value (toggle)
  if (enabled) delete entry.enabled; else entry.enabled = false;
  if (!(await saveConfig(cfg, send))) return;
  log.info('config', 'host toggled', { host: name, enabled });
  configTouched();
  // force a re-poll of just this host on the next cycle (a disabled stub or a fresh
  // entry would otherwise look "not stale" and hide the change for up to POLL_MS)
  invalidateHost(name);
  return send(200, { ok: true, host: name, enabled });
}

// ---------- directory completion: subdirectories of a path on a host ----------
// The path is passed as an ARGV element (sh -c 'script' sh <path>), never embedded in the
// script — user text cannot inject shell. Only directories are listed (cwd must be a dir).
const DIRS_SH = `
p=$1
[ -n "$p" ] || p=$HOME
case $p in "~") p=$HOME ;; "~/"*) p=$HOME/\${p#"~/"} ;; esac
[ -d "$p" ] || { echo "ERR not a directory: $p"; exit 0; }
cd "$p" || { echo "ERR cannot cd: $p"; exit 0; }
echo "PWD $(pwd)"
# dot-dirs only when the client asks (input ends with '.'), otherwise they dominate the list
dot=$2
for x in * .*; do
  [ "$x" = "." ] || [ "$x" = ".." ] || [ -d "$x" ] || continue
  case $x in .*) [ -n "$dot" ] || continue ;; esac
  echo "$x"
done
`;
async function handleApiDirs(req, res, url, send) {
  const host = hostByName(url.searchParams.get('host') || 'localhost');
  if (!host) return send(400, { error: 'unknown host' });
  const p = url.searchParams.get('path') || '';
  if (p.length > 4096) return send(400, { error: 'path too long' });
  const r = await runOn(host, ['sh', '-c', DIRS_SH, 'sh', p, url.searchParams.get('dot') || ''], CMD_TIMEOUT_MS, 1024 * 1024);
  if (!r.ok) {
    const msg = tmuxErr(r);
    return send(r.timeout ? 504 : 502, { error: msg });
  }
  const lines = r.stdout.split('\n').filter(Boolean);
  if (lines[0] && lines[0].startsWith('ERR ')) return send(404, { error: lines[0].slice(4) });
  const path = (lines[0] || '').replace(/^PWD /, '');
  return send(200, { path, dirs: lines.slice(1) });
}

// security headers applied to all responses (clickjacking, MIME-type sniffing, and referrer defense)
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // script-src is 'self' only: all app scripts live in external files
  // (public/app.js, public/login.js, /vendor/*.js) — no inline <script> or
  // eval(), so 'unsafe-inline'/'unsafe-eval' are not needed. This is what makes
  // an XSS payload (e.g. a crafted tmux/cwd name) non-executable.
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:",
};
// Add HSTS for HTTPS
if (TLS) {
  SEC_HEADERS['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains; preload';
}

// static files: unauthenticated browsers get the login page for '/', other assets 401.
// ETag (size+mtime) + Cache-Control: vendored assets are immutable, html revalidates.
// Text assets are served PRE-COMPRESSED: brotli when the client accepts it, gzip
// otherwise, both built once in the cache-fill path so every later request is a memcpy.
// Measured 760 KB → 181 KB at brotli q11; q6 keeps 96 % of that gain for ~4 ms on the
// biggest file (xterm.js 283 K → 61 K), which is why q6 and not the default q11.
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg']);
const BROTLI_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } };
const GZIP_OPTS = { level: 6 };
// does the client accept this encoding? `q=0` explicitly means "not acceptable"
function acceptsEncoding(header, name) {
  for (const part of String(header || '').split(',')) {
    const bits = part.trim().split(';');
    if (bits[0].trim().toLowerCase() !== name) continue;
    const q = bits.find((b) => b.trim().startsWith('q='));
    return !q || parseFloat(q.trim().slice(2)) > 0;
  }
  return false;
}
function pickEncoding(req, c) {
  if (!c.br) return null; // not compressible, or the data is too small to bother
  const accept = req.headers['accept-encoding'];
  if (acceptsEncoding(accept, 'br')) return 'br';
  if (c.gz && acceptsEncoding(accept, 'gzip')) return 'gz';
  return null;
}
// Serve one cached asset: 304 on a matching validator, else the pre-compressed body the
// client asked for. The ETag is still size+mtime but qualified with the representation:
// a client holding the brotli body must not be told "304" for a gzip/identity request.
function serveCached(req, res, c, cc) {
  const enc = pickEncoding(req, c);
  const etag = enc ? c.etag.replace(/"$/, '-' + enc + '"') : c.etag;
  const headers = { ETag: etag, 'Cache-Control': cc, ...(c.br ? { Vary: 'Accept-Encoding' } : {}), ...SEC_HEADERS };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  const body = enc === 'br' ? c.br : enc === 'gz' ? c.gz : c.buffer;
  res.writeHead(200, {
    'Content-Type': c.type,
    'Content-Length': body.length,
    ...(enc ? { 'Content-Encoding': enc === 'br' ? 'br' : 'gzip' } : {}),
    ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}
function serveStatic(req, res, url) {
  // the login page's assets: the only things an unauthenticated browser may fetch.
  // '/' serves login.html, which loads /login.js (form logic) + /vendor/qrcode.js
  // (renders the TOTP setup QR before login). Both are secret-free client code, so
  // exposing them pre-auth is safe — and required, since the login form can't work
  // without its own script.
  const isLoginAsset = url.pathname === '/vendor/qrcode.js' ||
                       url.pathname === '/login.js' ||
                       url.pathname === '/herdr-world-logo.svg' ||
                       url.pathname.startsWith('/fonts/');
  if (!authed(req) && !isLoginAsset) {
    if (url.pathname === '/') {
      // through the same stat/cache/ETag/compression path as every other asset: this
      // used to be a readFile per request with no validator, so the one route reachable
      // without a token could never answer 304 (and paid a disk read every hit)
      return serveFile(path.join(PUBLIC_DIR, 'login.html'), req, res, { code: 500, body: 'login page missing' });
    }
    res.writeHead(401, SEC_HEADERS); return res.end('unauthorized');
  }
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  try { p = decodeURIComponent(p); } catch {}
  // Use path.resolve and verify the resolved path starts with PUBLIC_DIR
  // Remove leading slash so path.resolve joins correctly
  const full = path.resolve(PUBLIC_DIR, p.replace(/^\//, ''));
  if (!full.startsWith(PUBLIC_DIR + path.sep) && full !== PUBLIC_DIR) {
    res.writeHead(404, SEC_HEADERS); return res.end('not found');
  }
  return serveFile(full, req, res);
}

// Serve one file below PUBLIC_DIR: stat → cache hit → pre-compressed body. Truly vendored
// libs (xterm, qrcode, the herdr-world town-art bundle) are immutable; space-art.js is OUR
// space-theme override and changes often, so it revalidates (no-cache + ETag) — otherwise a
// browser would keep a stale copy for a year and never see art fixes (e.g. the minion eye
// count). `missing` overrides the 404 for callers with their own error response.
function serveFile(full, req, res, missing) {
  const notFound = () => {
    if (missing) { res.writeHead(missing.code, SEC_HEADERS); return res.end(missing.body); }
    res.writeHead(404, SEC_HEADERS); res.end('not found');
  };
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) return notFound();
    const isVendored = full.startsWith(PUBLIC_DIR + path.sep + 'vendor' + path.sep);
    const isOurArt = full === path.join(PUBLIC_DIR, 'vendor', 'space-art.js');
    const cc = (isVendored && !isOurArt)
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';
    const c = staticCache.get(full);
    if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return serveCached(req, res, c, cc);
    fs.readFile(full, (err2, data) => {
      if (err2) return notFound();
      const ext = path.extname(full).toLowerCase();
      const entry = {
        size: st.size,
        mtimeMs: st.mtimeMs,
        buffer: data,
        type: MIME[path.extname(full)] || 'application/octet-stream',
        etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
        br: null,
        gz: null,
      };
      // one-time compression (fonts/images are already compressed containers: skipped)
      if (COMPRESSIBLE.has(ext) && data.length >= 1024) {
        try {
          entry.br = zlib.brotliCompressSync(data, BROTLI_OPTS);
          entry.gz = zlib.gzipSync(data, GZIP_OPTS);
        } catch { entry.br = null; entry.gz = null; }
      }
      staticCache.set(full, entry);
      serveCached(req, res, entry, cc);
    });
  });
}

// Parse /api/sessions/:host/:name and the /send-keys, /resize, /capture, /windows and
// /select-window sub-routes.
// Returns { hostName, sessName, action } ('' | 'send-keys' | 'resize' | 'capture' |
// 'windows' | 'select-window') or null when the pathname is not a session route.
function parseSessionRoute(pathname) {
  const m = pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)(?:\/(send-keys|resize|capture|windows|select-window))?$/);
  if (!m) return null;
  return { hostName: decodeURIComponent(m[1]), sessName: decodeURIComponent(m[2]), action: m[3] || '' };
}

// Validate a parsed session route: NAME_RE on both names, then host lookup.
// Sends the 400/404 itself; returns the host on success, null on failure.
function resolveSession(hostName, sessName, send) {
  if (!NAME_RE.test(hostName)) { send(400, { error: 'bad host name' }); return null; }
  if (!NAME_RE.test(sessName)) { send(400, { error: 'bad session name' }); return null; }
  const host = hostByName(hostName);
  if (!host) { send(404, { error: 'host not found' }); return null; }
  return host;
}

const server = (TLS ? https : http).createServer(tlsOpts, async (req, res) => {
  const t0 = Date.now();
  const send = (code, obj, extraHeaders = {}) => {
    // access line at debug (req.url, not url.pathname: send() is also the 400 path
    // where the URL failed to parse and `url` is still undefined)
    log.debug('http', `${req.method} ${req.url} → ${code}`, { ip: req.socket.remoteAddress || '?', ms: Date.now() - t0 });
    res.writeHead(code, { 'Content-Type': 'application/json', ...SEC_HEADERS, ...extraHeaders });
    // a pre-serialised body is passed as a string (GET /api/sessions caches its JSON per
    // poll generation); everything else is an object to encode
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
  };
  // an unparseable request target (e.g. absolute-form "GET http://[::1") must not throw
  // out of the handler — that leaves the connection hanging with no response
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(400, { error: 'bad request' }); }
  const ip = req.socket.remoteAddress || '?';
  try {
    // CSRF hardening: a cross-origin "simple" POST (text/plain) needs no preflight, so
    // require the JSON content-type every client already sends — otherwise a malicious
    // page could burn the victim IP's login rate-limit budget (blind, no cookie set)
    if ((req.method === 'POST' || req.method === 'PUT') &&
        !String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
      return send(415, { error: 'Content-Type: application/json required' });
    }
    if (req.method === 'POST' && url.pathname === '/login') return await handleLogin(req, res, url, send, ip);
    if (url.pathname === '/logout') {
      if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
      return handleLogout(req, res, send);
    }
    if (url.pathname.startsWith('/api/')) {
      if (req.method === 'GET' && url.pathname === '/api/totp/status') return handleTotpStatus(res, send); // public: login page
      if (req.method === 'GET' && url.pathname === '/api/version') return send(200, { version: VERSION }); // public: version info
      if (!authed(req)) return send(401, { error: 'unauthorized' });
      if (req.method === 'GET' && url.pathname === '/api/debug') return handleApiDebug(res, send);
      if (req.method === 'GET' && url.pathname === '/api/net-interfaces') return handleNetInterfaces(res, send); // authed: leaks local IPs, so gated
      if (url.pathname === '/api/sessions') return await handleApiSessions(req, res, url, send);
      if (url.pathname === '/api/sessions/rename') return await handleApiRename(req, res, send);
      if (url.pathname === '/api/config') return await handleApiConfig(req, res, send);
      if (url.pathname === '/api/hosts/toggle') return await handleHostToggle(req, res, send);
      if (url.pathname === '/api/totp/disable') return await handleTotpDisable(req, res, send);
      if (url.pathname === '/api/dirs') return await handleApiDirs(req, res, url, send);
      // New REST API endpoints
      if (url.pathname === '/api/hosts') return await handleAddHost(req, res, send);
      // Parse /api/hosts/:name
      let hostMatch = url.pathname.match(/^\/api\/hosts\/([^/]+)$/);
      if (hostMatch) {
        const name = decodeURIComponent(hostMatch[1]);
        if (!NAME_RE.test(name)) return send(400, { error: 'bad host name' });
        if (req.method === 'DELETE') return await handleRemoveHost(req, res, name, send);
        if (req.method === 'PUT') return await handleUpdateHost(req, res, name, send);
        return send(405, { error: 'method not allowed' });
      }
      // Parse /api/sessions/:host/:name and the /send-keys + /resize sub-routes
      const sess = parseSessionRoute(url.pathname);
      if (sess) {
        const host = resolveSession(sess.hostName, sess.sessName, send);
        if (!host) return;
        if (sess.action === 'send-keys') return await handleSendKeys(req, res, host, sess.sessName, send);
        if (sess.action === 'resize') return await handleResizeSession(req, res, host, sess.sessName, send);
        if (sess.action === 'capture') return await handleCaptureSession(req, res, host, sess.sessName, send, url);
        if (sess.action === 'windows') return await handleNewWindow(req, res, host, sess.sessName, send);
        if (sess.action === 'select-window') return await handleSelectWindow(req, res, host, sess.sessName, send);
        if (req.method === 'GET') return await handleGetSession(req, res, host, sess.sessName, send);
        if (req.method === 'DELETE') return await handleKillSession(req, res, host, sess.sessName, send);
        return send(405, { error: 'method not allowed' });
      }
      return send(404, { error: 'not found' });
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);
    res.writeHead(405, SEC_HEADERS); res.end();
  } catch (e) {
    log.error('http', 'unhandled error', { method: req.method, url: req.url, err: String((e && e.stack) || e) });
    send(500, { error: String(e.message || e) });
  }
});

// ---------- network usage: app-level bytes per socket (pre/post TLS layer) ----------
// one hook per socket (WeakSet guard: a TLS server may emit 'connection' and
// 'secureConnection' for the same socket). The WS upgrade reuses the socket, so
// terminal traffic is counted for free. Rate = last 5 s of per-second deltas
// (matches the poll cadence); totals are since server start. Disabled by
// config "netDisplay": false — then no hooks, no timer, no counting.
const netStats = { inTotal: 0, outTotal: 0, inSec: 0, outSec: 0, histIn: [], histOut: [], sum5In: 0, sum5Out: 0 };
const hookedSockets = new WeakSet();
function hookSocketBytes(s) {
  if (hookedSockets.has(s)) return;
  hookedSockets.add(s);
  s.on('data', (d) => { netStats.inTotal += d.length; netStats.inSec += d.length; });
  const ow = s.write.bind(s);
  s.write = (chunk, enc, cb) => {
    if (chunk) {
      const n = typeof chunk === 'string' ? Buffer.byteLength(chunk, typeof enc === 'string' ? enc : 'utf8') : chunk.length;
      netStats.outTotal += n; netStats.outSec += n;
    }
    return ow(chunk, enc, cb);
  };
}
if (NET_DISPLAY) {
  server.on('connection', hookSocketBytes);
  server.on('secureConnection', hookSocketBytes);
  setInterval(() => {
    // rolling 5s sums maintained incrementally (netRate no longer slices+reduces per call)
    const pushHist = (hist, sumKey, secKey) => {
      const v = netStats[secKey];
      if (hist.length >= 5) netStats[sumKey] -= hist[hist.length - 5]; // drop out of the 5-sample window
      hist.push(v);
      netStats[sumKey] += v;
      netStats[secKey] = 0;
      if (hist.length > 60) hist.shift(); // 60s cap never touches the last 5, so sum5 is unaffected
    };
    pushHist(netStats.histIn, 'sum5In', 'inSec');
    pushHist(netStats.histOut, 'sum5Out', 'outSec');
  }, 1000).unref();
}
function netRate() {
  // histIn/histOut: per-second samples (60 s cap) for the Space-view sparkline;
  // ≤ 120 small numbers per poll, and only ever sent when netDisplay is on.
  return { inBps: netStats.sum5In, outBps: netStats.sum5Out, inTotal: netStats.inTotal, outTotal: netStats.outTotal,
           histIn: netStats.histIn.slice(-60), histOut: netStats.histOut.slice(-60) };
}

// GET /api/debug — what the server sees right now (authed: it names hosts and their
// last errors). The browser-side half of the Debugging section: no shell on the box
// needed to see why a host is offline or a poll is stale.
function handleApiDebug(res, send) {
  const hosts = (hostsCache ? hostsCache.hosts : []).map((h) => ({
    name: h.name,
    state: h.state || 'unknown',
    lastPollAt: h.at ? new Date(h.at).toISOString() : null,
    lastError: h.error || null,
    sessions: (h.sessions || []).length,
  }));
  return send(200, {
    version: VERSION,
    node: process.version,
    pid: process.pid,
    uptimeS: Math.round(process.uptime()),
    logLevel,
    logFile: logFile || null,
    wsClients,
    heapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
    configError: configError || null,
    hosts,
  });
}

// ---------- websocket: browser ⇄ tmux session (local or over ssh) ----------
// terminal frames are tiny; bound per-message memory against a buggy/malicious client
// Keys the UI may inject via send-keys (phone shortcuts + special-key palette):
// whitelist — the client only names a key, the server decides the exact argv.
// Modifier prefixes are tmux's: C- ctrl, M- alt, S- shift. S-Tab is special:
// tmux 3.8's S-Tab is just a plain tab, so the real xterm Shift+Tab sequence
// (\x1b[Z) is sent with -l (literal).
const SEND_KEYS = {
  'S-Tab': ['-l', '\x1b[Z'],
};
// Base keys the palette may name: single characters, or tmux's named keys.
const KEY_BASES = new Set(['Escape', 'Enter', 'Space', 'Tab', 'BSpace', 'Up', 'Down', 'Left', 'Right', 'Pageup', 'Pagedown', 'Home', 'End', 'Delete', 'Insert', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10']);
for (const c of 'abcdefghijklmnopqrstuvwxyz0123456789;,.\/') KEY_BASES.add(c);
// Shift+letter/digit has no xterm key name → send the shifted character as a literal.
const SHIFTED = { '0': ')', '1': '!', '2': '@', '3': '#', '4': '$', '5': '%', '6': '^', '7': '&', '8': '*', '9': '(' };
// key name → tmux argv (null = reject). A name is a base key, or C-/M- (ctrl/alt,
// stackable) + base key — tmux's own syntax, passed through as-is. S- (shift) is
// only valid alone, on a letter or digit (→ literal, see SHIFTED); C-S-/M-S- are
// meaningless in a terminal and rejected (the client drops shift when ctrl/alt
// is locked).
function keyToArgv(k) {
  if (k in SEND_KEYS) return SEND_KEYS[k];
  // `;` is tmux's command separator: a bare one is eaten by the command parser
  // (tmux joins argv and re-parses it); `;;` is tmux's escape for a literal `;`.
  if (k === ';') return [';;'];
  if (KEY_BASES.has(k)) return [k];
  const m = /^(([CMS]-)+)(.+)$/.exec(k); // outer group: the whole modifier sequence (inner would only keep the last)
  if (!m) return null;
  const mods = m[1].split('-').filter(Boolean); // e.g. 'C-M-' → ['C','M']
  if (new Set(mods).size !== mods.length) return null; // duplicate modifier (C-C-a)
  if (mods.includes('S') && mods.length > 1) return null; // shift only alone (C-S-x is meaningless in a terminal)
  const base = m[3];
  if (!KEY_BASES.has(base)) return null;
  if (mods.length === 1 && mods[0] === 'S') {
    if (/^[a-z]$/.test(base)) return ['-l', base.toUpperCase()];
    if (base in SHIFTED) return ['-l', SHIFTED[base]];
    return null;
  }
  return [k];
}
const wss = new WebSocket.Server({ server, path: '/ws', maxPayload: 4 * 1024 * 1024 });

// Rate limiting for WebSocket connections per IP. Sized for the browser tab UI:
// each terminal tab holds ONE live WS (switching tabs no longer reconnects), and
// page reloads / re-attaches still churn connections — 10/min was hit by normal
// use and rejected sockets close the tab on the client. 30/min stays a real
// DoS bound while leaving room for a multi-tab session plus reloads.
const wsConnectionsByIp = new Map();
const WS_MAX_CONNECTIONS_PER_IP = 30;
const WS_RATE_WINDOW_MS = 60000; // 1 minute

function cleanupWsRateMap() {
  const now = Date.now();
  for (const [ip, data] of wsConnectionsByIp) {
    // Remove old timestamps outside the window
    data.timestamps = data.timestamps.filter(t => now - t < WS_RATE_WINDOW_MS);
    // Remove IPs with no recent connections
    if (data.timestamps.length === 0) {
      wsConnectionsByIp.delete(ip);
    }
  }
}
setInterval(cleanupWsRateMap, 60000).unref();

function isWsRateLimited(ip) {
  const now = Date.now();
  let data = wsConnectionsByIp.get(ip);
  if (!data) {
    data = { timestamps: [] };
    wsConnectionsByIp.set(ip, data);
  }
  // Remove old timestamps
  data.timestamps = data.timestamps.filter(t => now - t < WS_RATE_WINDOW_MS);
  if (data.timestamps.length >= WS_MAX_CONNECTIONS_PER_IP) {
    return true;
  }
  data.timestamps.push(now);
  return false;
}

wss.on('connection', (ws, req) => {
  wsClients++;
  refreshHosts().catch((e) => log.error('poll', 'refresh failed', { err: String((e && e.stack) || e) })); // a client just arrived → fresh data now
  const ip = req.socket.remoteAddress || '?';
  const t0 = Date.now();
  let bytesIn = 0, bytesOut = 0;
  // Rate limit WebSocket connections per IP
  if (isWsRateLimited(ip)) {
    log.warn('ws', 'rejected: too many connections from this IP', { ip });
    ws.close(4290, 'too many WebSocket connections from this IP');
    return;
  }
  // sync listener: a throw here is an uncaughtException (server exit) — guard the parse
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { log.warn('ws', 'rejected: bad request', { ip, url: req.url }); ws.close(1002, 'bad request'); return; }
  // CSWSH hardening: if an Origin header is sent (browsers), ensure it matches Host
  const origin = req.headers.origin;
  if (origin) {
    try {
      const oh = new URL(origin).host;
      if (oh && req.headers.host && oh.toLowerCase() !== req.headers.host.toLowerCase()) {
        log.warn('ws', 'rejected: cross-origin', { ip, origin });
        ws.close(4403, 'cross-origin forbidden'); return;
      }
    } catch {
      log.warn('ws', 'rejected: bad origin', { ip, origin });
      ws.close(4403, 'bad origin'); return;
    }
  }
  // brute-force guard (same 5 / 15 min per source IP as /login): the WS handshake
  // accepts ?token= with no throttle today, so under 2FA-off a wrong token is
  // brute-forceable over the socket — cap it like /login does.
  if (tooManyLogins(ip)) { log.warn('ws', 'rejected: too many attempts', { ip }); ws.close(4401, 'too many attempts, try again in 15 min'); return; }
  // auth: cookie (same-origin browsers) or ?token= (non-browser clients). With a TOTP
  // secret enrolled the raw token is rejected here too — only the session cookie
  // (token + code at login) gets through, whichever way the raw token is presented
  // (?token=, a raw-token cookie, or Authorization: Bearer — authed() gates all
  // three identically; see the comment there). Prefer the `Authorization: Bearer` header
  // over ?token= for non-browser clients: query strings land in proxy / access logs
  // and the Referer header, leaking the token. ?token= is retained only for the
  // pitux/mobile companion (which can't set a custom header); its residual risk
  // (token in logs) is closed by enrolling 2FA, which rejects the raw token here.
  if (token() && !authed(req) && !(totpSecret() === null && validToken(url.searchParams.get('token')))) {
    recordLoginFail(ip);
    // ip only — req.url carries ?token= and must not be logged
    log.warn('ws', 'rejected: unauthorized', { ip });
    ws.close(4401, 'unauthorized'); return;
  }
  const host = hostByName(url.searchParams.get('host') || 'localhost');
  const name = url.searchParams.get('session') || '';
  if (!host) { log.warn('ws', 'rejected: unknown host', { ip, host: url.searchParams.get('host') }); ws.close(4000, 'unknown host'); return; }
  if (!NAME_RE.test(name)) { log.warn('ws', 'rejected: bad session name', { ip, session: name }); ws.close(4000, 'bad session name'); return; }

  // initial size from the client (its fitted xterm), so the pty starts at the right size
  const clamp = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 2 && n <= 1000 ? n : d; };
  const cols = clamp(url.searchParams.get('cols'), 80);
  const rows = clamp(url.searchParams.get('rows'), 24);
  log.debug('ws', 'connect', { ip, host: host.name, session: name, cols, rows, remote: !!host.ssh });

  // the pty is spawned asynchronously (after has-session); queue messages until it exists,
  // otherwise the client's first resize (sent on ws open) is lost. Bounded like the
  // client's input queue: a stalled attach must not accumulate messages forever.
  let term = null;
  let closed = false;
  const pending = [];
  const PENDING_MAX = 1000;
  const handleMsg = (m) => {
    if (m.type === 'input') {
      // input arrives as a single `data` string or a `chunks` array (the client
      // coalesces fast typing into one frame). Both are plain text written to the
      // pty in order; validate each piece is a string before writing.
      const parts = Array.isArray(m.chunks) ? m.chunks : (typeof m.data === 'string' ? [m.data] : []);
      for (const p of parts) { bytesIn += p.length; if (typeof p === 'string') { try { term.write(p); } catch {} } }
    }
    else if (m.type === 'resize' && m.cols > 0 && m.rows > 0) {
      // clamp like the WS URL path: an unbounded size would grow the remote tmux window
      // to limit-width/limit-height (default 10000×10000 = 100M cells, GBs of RAM)
      const c = Math.min(1000, Math.max(2, Math.floor(m.cols)));
      const r = Math.min(500, Math.max(2, Math.floor(m.rows)));
      try { term.resize(c, r); } catch {}
    } else if (m.type === 'send-keys' && Array.isArray(m.keys) && m.keys.length > 0 && m.keys.length <= 8 && m.keys.every((k) => typeof k === 'string' && keyToArgv(k) !== null)) {
      // phone shortcuts + special-key palette: inject via `tmux send-keys` ON THE
      // HOST (ssh or local), targeting the session's active pane — what the client
      // is looking at. Immune to client-side focus loss (tapping the button blurs
      // the terminal) and to xterm's bracketed-paste wrapping (paste() would hand
      // the app a literal paste, not an Esc key).
      // One invocation per key, sequential (order preserved): tmux's -l flag
      // applies to ALL following args, so mixing literal and named keys in one
      // call would corrupt the sequence. ~5 ms each with a warm ControlMaster.
      sendKeysToSession(host, name, m.keys).then((r) => {
        // log, don't swallow: a dead ssh link / unknown session would otherwise
        // make the palette look broken with zero trace (journal: journalctl --user -u tmux-webhub)
        if (!r.ok) log.warn('ws', `send-keys ${r.failedKey} failed`, { host: host.name, session: name, err: r.error });
      }).catch((e) => log.error('ws', 'send-keys failed', { host: host.name, session: name, err: String((e && e.stack) || e) }));
    }
  };
  ws.on('message', (msg) => {
    let m;
    try { m = JSON.parse(msg.toString()); } catch { return; }
    if (!term) {
      if (pending.length >= PENDING_MAX) pending.shift(); // drop oldest
      pending.push(m);
    } else handleMsg(m);
  });
  ws.on('error', () => {}); // socket errors always lead to 'close'; avoid unhandled throw
  ws.on('close', (code, reason) => {
    wsClients--;
    closed = true;
    if (term) { try { term.kill(); } catch {} } // detach; tmux session keeps running
    log.debug('ws', 'close', { host: host.name, session: name, code, reason: reason ? reason.toString() : '', durS: Math.round((Date.now() - t0) / 1000), inKB: Math.round(bytesIn / 1024), outKB: Math.round(bytesOut / 1024) });
  });

  runOn(host, ['tmux', 'has-session', '-t', name], 6000).then((r) => {
    if (closed) return;
    try {
      if (!r.ok) {
        // the real cause (ssh exit 255, auth failure, timeout) lives in stderr — log it,
        // the client only gets the generic close reason
        log.warn('ws', 'attach failed: no such tmux session', { host: host.name, session: name, err: lastLine(r.stderr || r.stdout) || (r.timeout ? 'timed out' : 'unknown') });
        ws.close(4001, 'no such tmux session'); return;
      }
      // interactive attach: -tt forces remote pty allocation (plain ssh does not allocate one
      // when spawned from node-pty), no -T obviously
      const remote = ['tmux', 'attach-session', '-t', name].map(shellQuote).join(' ');
      const args = host.ssh
        ? ['ssh', '-tt', ...sshOptsFor(host, SSH_OPTS), sshSplit(host.ssh).target, remote]
        : ['tmux', 'attach-session', '-t', name];
      term = pty.spawn(args[0], args.slice(1), {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: process.env.HOME,
        env: process.env,
      });
      // Protocol: server→client text frames = terminal output (xterm 5.5 write() takes strings,
      // NOT Blobs — binary frames would arrive as Blob and be silently dropped by the browser).
      // Backpressure: pause the pty when the client's socket buffer exceeds WS_PAUSE_BYTES
      // (the frame already read is still sent — pausing only stops FURTHER reads, so no
      // output is lost); the send callback fires when the queue flushes and resumes the pty
      // once bufferedAmount is back under WS_RESUME_BYTES.
      let ptyPaused = false;
      const maybeResumePty = () => {
        if (ptyPaused && ws.bufferedAmount < WS_RESUME_BYTES) { ptyPaused = false; term.resume(); }
      };
      term.onData((data) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        bytesOut += data.length;
        if (!ptyPaused && ws.bufferedAmount > WS_PAUSE_BYTES) { ptyPaused = true; term.pause(); }
        ws.send(data, maybeResumePty);
      });
      term.onExit(({ exitCode }) => {
        log.info('ws', 'pty exited', { host: host.name, session: name, exitCode });
        try { ws.close(1000, 'session ended'); } catch {}
      });
      for (const m of pending.splice(0)) handleMsg(m);
    } catch (e) {
      log.error('ws', 'pty spawn failed', { host: host.name, session: name, err: String((e && e.stack) || e) });
      try { ws.close(4002, 'attach failed: ' + (e.message || e)); } catch {}
    }
  });
});

// ---------- process-level safety net ----------
process.on('unhandledRejection', (reason) => {
  log.error('process', 'unhandled rejection (continuing)', { err: String((reason && reason.stack) || reason) });
});
process.on('uncaughtException', (err) => {
  log.error('process', 'uncaught exception, shutting down', { err: String((err && err.stack) || err) });
  try { server.close(); } catch {}
  setTimeout(() => process.exit(1), 500).unref();
});

server.listen(PORT, HOST, () => {
  const proto = TLS ? 'https' : 'http';
  const twoFaNote = TWOFA ? `  2FA: ${TWOFA}${totpSecret() ? ', enrolled' : ', not enrolled'}` : '';
  console.log(`tmux-webhub on ${proto}://${HOST}:${PORT}  (pi: ${PI_CMD}, config: ${CONFIG_FILE}, log level: ${logLevel})` + (token() ? '' : '  ⚠ NO token configured — open access') + twoFaNote);
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') log.error('http', `port ${PORT} already in use (PC_PORT to change)`);
  else log.error('http', 'server error', { err: String((e && e.stack) || e) });
  process.exit(1);
});
