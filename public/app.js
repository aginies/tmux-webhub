'use strict';

// ---------- state ----------
let hosts = [];        // [{name, state, error?, sessions:[{name, attached, cwd, activity}]}]
let active = null;     // {key, host, name, ws, dataSub}
let splitActive = null; // {key, host, name, ws, dataSub} — split pane session
let splitTerm = null;   // second xterm instance for split view
let splitFit = null;    // fit addon for split terminal
// Pending "+New" boot reveal: after creating a session we attach it HIDDEN (the
// terminal window stays covered by the placeholder + the modal) and only reveal it
// once the command produces VISIBLE output — otherwise the window flashes empty
// while a slow command (e.g. pi-bolt) is still booting. {st, s, timer} or null.
let bootReveal = null;
// Tab sessions within the terminal window: shared xterm, one WS per tab.
// { key, host, name, ws, dataSub } — active tab is at tabs[activeTab]
let tabs = [];        // array of tab objects
let activeTab = -1;   // index into tabs, -1 = no tabs open
// Whether the terminal window opens new sessions as TABS (one shared xterm, one WS
// each) or as a LEGACY single-session swap (detach + attach). Browser-only pref,
// persisted like the theme. Default ON (current behavior). Toggling OFF while tabs
// are open collapses them to the selected tab (see setTabsEnabled).
let tabsEnabled = localStorage.getItem('pc.tabs') === '1';
// host → sessions lookup, rebuilt once per renderChips so displayName is O(1)/chip instead
// of an O(#hosts) hosts.find per chip (render is O(sessions × hosts) otherwise).
let hostSessionsLookup = null;
// Last rendered +New host <select> (names/reachability/enabled), so populateHostSelect()
// can skip a DOM rebuild when nothing changed. Declared here — NOT next to its function —
// because setView(view) runs while this file is still being evaluated and calls
// populateHostSelect(): a `let` further down would be in its temporal dead zone and throw
// "Cannot access 'lastHostsSnap' before initialization", aborting the rest of app.js (every
// handler below it — ⎋ Pg↑ Pg↓ ⌨, the ✕ detach, the keys palette, refresh() — never binds).
let lastHostsSnap = '';

// "Needs you": a session that is idle right now and that you have not looked at since
// it last worked. State-based (not transition-based) on purpose: a session that was
// already idle when the page loaded counts too — that is exactly what a minion standing
// still in Space view means, so the 🔔 count and the scene agree (it used to count only
// active→settled transitions observed while the page was open, so 3 idle minions could
// show "🔔 1"). Looking at a session (attaching, or a terminal open on it) acknowledges
// it; real output after that re-arms it, so its next settle asks for you again.
const needsYou = new Set();      // keys (host:name) idle and not yet looked at
const needsYouAck = new Set();   // keys you have looked at since they last worked
const needsYouArmed = new Set(); // keys we have observed idle since that acknowledgement
let filterNeedsYou = false;      // list filtered to needs-you chips only

const $ = (id) => document.getElementById(id);
const keyOf = (host, name) => host + ':' + name; // neither may contain ':' (server-enforced)
const allSessions = () => hosts.flatMap((h) => h.sessions.map((s) => ({ ...s, host: h.name })));
const findSession = (key) => allSessions().find((x) => keyOf(x.host, x.name) === key);
// session-name rule — also implemented in server.js (NAME_RE) and pitux
// (valid_name); keep the three in sync.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NAME_ERR = 'name: start with letter/digit, then letters, digits, . _ -';

// fetch a JSON API endpoint → { ok, d, status }; d is {} if the body isn't JSON
const api = async (url, opts) => {
  const r = await fetch(url, opts);
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, d, status: r.status };
};

// ---------- modal plumbing ----------
// Every dialog is a <div class="modal-bg"> whose ✕ / Cancel button and backdrop
// click all mean "close", plus a #*-err line for the server's message. Shared so
// the five dialogs (rename, peek, kill, host visibility, +New) cannot drift.

// Show a failed request's error in a dialog's err line (the server's own message,
// or `fallback` when it sent none — a non-JSON body or a proxy error page).
const showErr = (el, d, fallback = 'failed') => { el.textContent = (d && d.error) || fallback; };

// Open/close a backdrop element. The backdrop click only closes when the click
// landed ON the backdrop, not on a child (a click inside the panel bubbles up).
const openModal = (bg) => bg.classList.add('open');
const closeModal = (bg) => bg.classList.remove('open');

// Wire one dialog: the backdrop closes it, and `onClose` runs extra teardown.
// `cancel` is the element that means "never mind" (named `-close` or `-cancel` per
// dialog — passed in rather than derived, so #modal-bg/#ns-cancel is not missed).
// `onClose` runs BEFORE the backdrop is hidden and may return true to mean "I took
// over — do NOT close": the +New dialog does that when a create is in flight, since
// revealing the hidden terminal is the alternative to closing. Returns the close
// function so the rest of the code can call it explicitly.
function wireModal(bg, { cancel, ok, doOk, onClose } = {}) {
  const close = () => { if (onClose && onClose()) return; closeModal(bg); };
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
  if (cancel) cancel.onclick = close;
  if (ok && doOk) ok.onclick = doOk;
  return close;
}

// ---------- terminal ----------
// Single source of truth for the xterm palette per UI theme. Both the main and
// split terminals read from here; the CSS custom properties above style the chrome.
const TERM_THEMES = {
  // town (default): Tokyo Night, matching the herdr-world terminal palette
  town: {
    background: '#0b0d12', foreground: '#c9cdd6', cursor: '#7aa2f7',
    selectionBackground: '#2a3a5f',
    black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68',
    blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
    brightBlack: '#414868', brightRed: '#ff9e9e', brightGreen: '#b8e991', brightYellow: '#f0c987',
    brightBlue: '#9db8ff', brightMagenta: '#d0b8ff', brightCyan: '#9fdcff', brightWhite: '#c0caf5',
  },
  // classic dark: the pre-Town palette
  classic: {
    background: '#14161a', foreground: '#d7dae0', cursor: '#d7dae0',
    selectionBackground: '#264f78',
    black: '#14161a', red: '#f85149', green: '#3fb950', yellow: '#d29922',
    blue: '#4f8cff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#d7dae0',
    brightBlack: '#565a63', brightRed: '#ff7b72', brightGreen: '#56d364', brightYellow: '#e3b341',
    brightBlue: '#79b8ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#ffffff',
  },
  light: {
    background: '#ffffff', foreground: '#1f2328', cursor: '#1f2328',
    selectionBackground: '#0969da',
    black: '#1f2328', red: '#cf222e', green: '#1a7f37', yellow: '#9a6700',
    blue: '#0969da', magenta: '#8250df', cyan: '#0550ae', white: '#656d76',
    brightBlack: '#656d76', brightRed: '#a40e26', brightGreen: '#037303', brightYellow: '#6c3f00',
    brightBlue: '#004085', brightMagenta: '#5a32a3', brightCyan: '#015392', brightWhite: '#24292f',
  },
  contrast: {
    background: '#000000', foreground: '#ffffff', cursor: '#ffffff',
    selectionBackground: '#00ffff',
    black: '#000000', red: '#ff0000', green: '#00ff00', yellow: '#ffff00',
    blue: '#0000ff', magenta: '#ff00ff', cyan: '#00ffff', white: '#ffffff',
    brightBlack: '#808080', brightRed: '#ff8080', brightGreen: '#80ff80', brightYellow: '#ffff80',
    brightBlue: '#8080ff', brightMagenta: '#ff80ff', brightCyan: '#80ffff', brightWhite: '#ffffff',
  },
};
const getTermTheme = (name) => TERM_THEMES[name] || TERM_THEMES.town;

const term = new Terminal({
  cursorBlink: true,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: 13,
  theme: getTermTheme(getTheme()),
  scrollback: 5000,
});
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open($('term'));

let resizeSendTimer = null;
function fitTerm() {
  // currentConn(): the resize must reach the ACTIVE TAB's ws in tab mode
  // (`active` is null there) — otherwise window/drag resizes never reach tmux
  if (!currentConn()) return;
  try {
    fit.fit(); // immediate: the xterm layout must follow the container right away
    // throttle the ws.send: a resize drag fires per pixel and each send is a tmux
    // resize over ssh — a trailing send at 100 ms keeps the final size exact
    if (resizeSendTimer) return;
    resizeSendTimer = setTimeout(() => {
      resizeSendTimer = null;
      const conn = currentConn(); // re-resolve: the tab may have switched during the throttle
      if (conn && conn.ws.readyState === WebSocket.OPEN) {
        try { conn.ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows })); } catch {}
      }
    }, 100);
  } catch {}
  // also fit split terminal if open
  if (splitTerm && splitFit) {
    try {
      splitFit.fit();
    } catch {}
  }
}
window.addEventListener('resize', () => {
  fitTerm();
  if (window.termwinClamp) {
    window.termwinClamp();
    // second pass next frame: a transient scrollbar can shrink the work
    // area on the first layout, and the final clamp must use its real size
    requestAnimationFrame(() => window.termwinClamp());
  }
});

// ---------- two-finger touch scroll (smartphone) ----------
// xterm's built-in touch handling only tracks the first finger (one-finger drag
// scrolls); a two-finger gesture would otherwise become a browser pinch-zoom.
// Intercept two-finger vertical drag and turn it into buffer scrolling, like a
// mouse wheel: fingers up → into history, fingers down → back to the bottom.
// Listeners sit on #termwrap in the CAPTURE phase: at the target element
// listeners fire in registration order (xterm's were registered first), so
// only a capture-phase ancestor can intercept the gesture before xterm sees it.
(() => {
  const el = $('termwrap');
  let ids = null;      // touch identifiers of the ongoing two-finger gesture
  let lastY = 0;       // mean clientY of those touches
  let pendingPx = 0;   // sub-line remainder, so slow drags still scroll

  const meanY = (e) => {
    let y = 0, n = 0;
    for (const t of e.touches) if (ids.has(t.identifier)) { y += t.clientY; n++; }
    return n ? y / n : null;
  };

  el.addEventListener('touchstart', (e) => {
    if (!ids && e.touches.length >= 2) {
      ids = new Set([e.touches[0].identifier, e.touches[1].identifier]);
      lastY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      pendingPx = 0;
      e.stopPropagation(); // don't let xterm's one-finger handler latch on
    }
  }, { capture: true, passive: false });

  el.addEventListener('touchmove', (e) => {
    if (!ids) return;
    e.preventDefault();    // no pinch-zoom / page scroll
    e.stopPropagation();   // xterm's touches[0] handler would double-scroll
    const y = meanY(e);
    if (y === null) return;
    pendingPx += lastY - y; // >0: fingers moved up
    lastY = y;
    const rowH = el.querySelector('.xterm-rows > div')?.clientHeight || 19;
    while (Math.abs(pendingPx) >= rowH) {
      term.scrollLines(pendingPx > 0 ? -1 : 1); // negative = up into history
      pendingPx -= pendingPx > 0 ? rowH : -rowH;
    }
  }, { capture: true, passive: false });

  const end = (e) => {
    if (!ids) return;
    for (const t of e.changedTouches) ids.delete(t.identifier);
    if (ids.size === 0) { ids = null; pendingPx = 0; }
    // while a tracked finger is still down, keep intercepting moves: xterm's
    // one-finger baseline is stale mid-gesture and would jump the remaining finger
  };
  el.addEventListener('touchend', end, { capture: true, passive: false });
  el.addEventListener('touchcancel', end, { capture: true, passive: false });
})();

// Shared WebSocket attach for a terminal. Builds the ws URL, creates the state
// object, and wires the bounded input queue (keystrokes typed before the ws opens
// are queued and flushed on open — the server queues its side until the pty exists,
// so the client must too; bounded so a stalled WS can't accumulate forever), the
// open-flush, and the output handler. The caller assigns the returned state to
// active/splitActive and adds its own onclose + focus/fit behavior via onOpen.
function connectTerminal(key, host, name, term, onOpen) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?host=${encodeURIComponent(host)}&session=${encodeURIComponent(name)}&cols=${term.cols}&rows=${term.rows}`);
  const st = { key, host, name, ws, term };
  // input coalescing: buffer keystrokes and flush ONE frame per ~INPUT_FLUSH_MS
  // window instead of one frame per keystroke. Fast typing then sends fewer, larger
  // frames (less per-frame JSON + WS overhead); normal typing feels unchanged (the
  // window is a few ms). Paste already arrives as a single chunk from xterm. The
  // buffer is bounded (drop oldest) so a stuck CONNECTING socket can't grow it.
  const INPUT_FLUSH_MS = 8;
  const INPUT_MAX = 1000;
  let buf = [];
  let flushTimer = null;
  const flush = () => {
    flushTimer = null;
    if (!buf.length || ws.readyState !== WebSocket.OPEN) return; // keep buf until open
    const chunks = buf; buf = [];
    ws.send(JSON.stringify({ type: 'input', data: chunks.join(''), chunks }));
  };
  st.dataSub = term.onData((d) => {
    if (st.active === false) return; // only the active tab sends input (undefined = non-tab path, allowed)
    buf.push(d);
    if (buf.length >= INPUT_MAX) buf.shift(); // drop oldest
    if (flushTimer == null) flushTimer = setTimeout(flush, INPUT_FLUSH_MS);
  });
  ws.onopen = () => {
    flush(); // send anything buffered while CONNECTING
    if (onOpen) onOpen();
  };
  ws.onmessage = (ev) => {
    // server→client text frames ARE the terminal output (no control messages from server)
    // only write if this tab is active (other tabs' WS stay open but don't pollute the display)
    if (st.active !== false && typeof ev.data === 'string') term.write(ev.data);
  };
  return st;
}

// True if the terminal's parsed buffer has non-whitespace text in any row ABOVE the
// last one. On attach, tmux first redraws the current screen: for a freshly created
// session the main area is BLANK, but the bottom row (tmux's status bar — session /
// window name) is drawn immediately and DOES contain visible text. So "any visible
// text" would fire too early; we specifically wait for the command's output to land
// in the rows above the status bar, which is what makes the window non-empty.
function hasMainContent() {
  const buf = term.buffer.active;
  const total = buf.length;
  const start = Math.max(0, total - term.rows); // first visible row (skips scrollback)
  const end = total - 1; // exclude the last visible row (the status bar)
  for (let r = start; r < end; r++) {
    const line = buf.getLine(r);
    if (line && line.translateToString(true).trim()) return true;
  }
  return false;
}

// Reveal a hidden (+New boot) terminal: mirror attach()'s non-hidden reveal path.
// Guards on `active === st` so a detach in the meantime is a no-op. Async: right
// after a create the in-memory host list is still stale (the server's background
// re-poll lags the POST), so if the session isn't found we refresh once to get the
// real name/cwd for the termbar instead of showing the raw key.
async function doReveal(st, s) {
  // st is the current connection if it's the non-tab attach OR the active tab
  const isCurrent = () => active === st || (activeTab >= 0 && tabs[activeTab] === st);
  if (!isCurrent()) return;
  let ss = s || findSession(st.key);
  if (!ss) { await refresh(); ss = findSession(st.key); }
  if (!isCurrent()) return; // detached/switched during the refresh
  showTownSession(st.key);
  $('placeholder').style.display = 'none';
  $('t-detach').style.display = '';
  $('t-name').textContent = ss ? `${displayName(ss)}  [${ss.host}:${ss.name}]` : st.key;
  $('t-cwd').textContent = ss ? ss.cwd : '';
  if (ss) updateLocalBadge(ss); // ss can still be undefined (session already gone) — don't crash
  closeModal(modal); // the +New modal was kept open showing "starting…"
  fitTerm(); term.focus();
  syncTermButtons();
  renderChips();
}

// Called when the booting session emits visible output (or the safety timer fires).
function revealTerminal() {
  if (!bootReveal) return;
  const { st, s } = bootReveal;
  clearTimeout(bootReveal.timer);
  bootReveal = null;
  doReveal(st, s); // async; safe to fire-and-forget
}

// Attach was done hidden: watch the buffer and reveal once the command's output has
// landed in the rows above the status bar; a safety timer reveals anyway so a
// silent/very slow command can't keep the modal open forever.
function setupBootReveal(st, s) {
  const orig = st.ws.onmessage;
  st.ws.onmessage = (ev) => {
    if (orig) orig(ev); // writes the frame to term (updates the parsed buffer)
    if (bootReveal && bootReveal.st === st && hasMainContent()) revealTerminal();
  };
  bootReveal = { st, s, timer: setTimeout(revealTerminal, 8000) };
}

// Close the +New modal. If a create is in flight (bootReveal pending) the session
// already exists — reveal the (hidden) terminal instead of just closing, so the
// user is never left staring at "starting…" with no window. Returns true when it
// took over, so wireModal leaves the backdrop alone (doReveal closes it later).
function closeNewModal() {
  if (bootReveal) { revealTerminal(); return true; }
  closeModal(modal);
}

// Drop a session from the in-memory host list and repaint right away. Called the
// moment we learn a session has ended (its WS closed with 'session ended') so its
// town desk + chip vanish immediately instead of lingering until the next poll — a
// dead desk must not stay clickable (clicking it would just fail with 'no such
// tmux session'). The next poll reconciles (the server's list already lacks it), so
// this optimistic drop is safe. No-op if the session isn't in the list.
function dropSession(key) {
  const idx = key.indexOf(':');
  if (idx < 0) return;
  const host = key.slice(0, idx), name = key.slice(idx + 1);
  let changed = false;
  for (const h of hosts) {
    if (h.name !== host || !Array.isArray(h.sessions)) continue;
    const before = h.sessions.length;
    h.sessions = h.sessions.filter((s) => s.name !== name);
    if (h.sessions.length !== before) changed = true;
  }
  if (!changed) return;
  // currentConn(): in tab mode `active` is null — passing it would clear the
  // Town highlight (red desk outline) of the selected tab on every poll
  const conn = currentConn();
  if (townView && view === 'town') townView.update(hosts, conn && conn.key);
  if (view === 'list') renderChips();
}

// ---------- tab sessions within the terminal window ----------
// Shared xterm instance, one WebSocket per tab. Switching a tab closes the old WS
// and opens a new one on the same terminal.
function findTab(key) {
  return tabs.findIndex((t) => t.key === key);
}
// The shared teardown of the terminal window: clear the screen, take the town
// highlight off, and reset the header / placeholder / buttons / chips. Used by
// detach() (after it has closed the socket and nulled `active` — syncTermButtons()
// reads `active`) and by the two "last tab went away" paths, which can't call
// detach() because `active` is null in tab mode.
function resetTerminalWindow() {
  term.reset(); // clean screen: stale content must not linger behind the placeholder
  clearTownSession();
  $('placeholder').style.display = 'flex';
  $('t-detach').style.display = 'none';
  $('keys-bg').classList.remove('open');
  $('rn-bg').classList.remove('open');
  $('t-name').textContent = 'no session selected';
  $('t-cwd').textContent = '';
  $('t-local').style.display = 'none';
  syncTermButtons();
  renderChips();
}
// Transient banner under the header — used for recoverable conditions the user
// should understand (e.g. the server's WS rate limit), auto-hides.
let toastTimer = null;
function hideToast() {
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  const el = $('toast');
  if (el) el.classList.remove('show');
}
function showToast(msg, ms) {
  const el = $('toast');
  if (!el) return;
  hideToast(); // retire the previous toast (its timer AND its .show) before this one's
  el.textContent = msg;
  el.classList.add('show');
  toastTimer = setTimeout(() => { el.classList.remove('show'); toastTimer = null; }, ms || 8000);
}
// Set up ws.onclose for a tab — if the WS dies (server disconnect, session killed),
// remove the tab and switch to the next available one.
function setupTabClose(tab) {
  tab.ws.onclose = (ev) => {
    const idx = findTab(tab.key);
    if (idx === -1) return; // already removed
    const wasActive = (idx === activeTab);
    const sessionEnded = /session ended/i.test(ev.reason || '');
    // Rate-limited by the server (too many WS connections this minute): keep the
    // tab even if it was ACTIVE, mark it dead and explain — clicking it reconnects.
    // Removing it would silently eat the window (the 4290 arrives right after a
    // tab open, when it's usually the only/active one).
    if (ev.code === 4290) {
      tab.wsDead = true;
      try { tab.dataSub.dispose(); } catch {}
      renderTabs();
      showToast('⚠ Too many terminal connections this minute — click the tab to reconnect in a few seconds.');
      return;
    }
    if (!wasActive && !sessionEnded) {
      // A BACKGROUND tab lost its WS (network blip / server restart) — keep the
      // tab and mark the socket dead; switchTab reconnects on activation. Only a
      // real 'session ended' or the death of the ACTIVE tab removes the tab.
      tab.wsDead = true;
      try { tab.dataSub.dispose(); } catch {}
      renderTabs();
      return;
    }
    try { tab.dataSub.dispose(); } catch {}
    tabs.splice(idx, 1);
    settleActiveAfterRemoval(idx, wasActive); // last tab gone
    renderTabs();
    const why = ev.reason ? ev.reason : 'connection closed';
    term.write('\x1b[90m[' + why + ' — ' + tab.key + ']\x1b[0m\r\n');
  };
}
function openTab(key, opts) {
  opts = opts || {};
  const idx = findTab(key);
  if (idx !== -1) { switchTab(idx); return idx; }
  const s = opts.session || findSession(key);
  const sessionName = (opts && opts.name) || (s ? s.name : key.split(':').pop());
  const host = (opts && opts.host) || (s ? s.host : 'localhost');
  // Deactivate the current tab but KEEP ITS WS OPEN (st.active gates its I/O) —
  // see switchTab for why we don't close/reconnect per switch (server WS rate limit)
  if (activeTab >= 0 && activeTab < tabs.length) tabs[activeTab].active = false;
  term.reset(); // clear old content before new tab's tmux redraw
  const st = connectTerminal(key, host, sessionName, term, () => {
    if (activeTab === tabs.length - 1) { fitTerm(); term.focus(); }
  });
  st.tabIdx = tabs.length;
  st.active = true;
  tabs.push(st);
  setupTabClose(st);
  activeTab = tabs.length - 1;
  markSeen(st.key); // you're looking at it now — it no longer "needs you"
  renderNeedsYouBadge();
  updateLocalBadge(findSession(st.key));
  // Town view: move the active-desk highlight (red outline) to the new tab now —
  // don't wait for the next poll to catch up
  showTownSession(st.key);
  if (view === 'list') renderChips(); // move the selection ring to the new tab now
  syncTermButtons();
  return activeTab;
}
function switchTab(idx) {
  const cur0 = tabs[idx];
  // clicking the ALREADY-active tab only does something when its socket is dead
  // (rate-limited / blipped) — then it's the reconnect gesture the toast promises
  if (idx === activeTab && !(cur0 && (cur0.wsDead || !cur0.ws || cur0.ws.readyState >= WebSocket.CLOSING))) return;
  // Deactivate the current tab but KEEP ITS WS OPEN: reconnecting on every switch
  // hammers the server's WS rate limiter (10 conn/min/IP → close 4290 → tab removed
  // → window closes) and re-spawns ssh+tmux-attach per switch. The st.active flag
  // already gates its input/output while inactive.
  if (activeTab >= 0 && activeTab < tabs.length && activeTab !== idx) tabs[activeTab].active = false;
  activeTab = idx;
  const tab = tabs[idx];
  if (!tab) return;
  // clear terminal so only the new tab's content shows
  term.reset();
  const wsDead = !tab.ws || tab.wsDead || tab.ws.readyState >= WebSocket.CLOSING;
  if (wsDead) {
    // WS died while the tab was inactive (network blip / server restart):
    // fresh attach — tmux full-redraws the screen on attach
    try { tab.dataSub.dispose(); } catch {}
    const st = connectTerminal(tab.key, tab.host, tab.name, term, () => {
      fitTerm(); term.focus();
    });
    st.active = true;
    tabs[idx] = st; // replace in array so the onData closure's st IS tabs[idx]
    setupTabClose(st);
    // the reconnect gesture succeeded — retire any rate-limit/blip toast
    hideToast();
  } else {
    tab.active = true;
    // The WS was never closed, so tmux won't redraw spontaneously: toggle the pty
    // size by one row (two SIGWINCHes) to force a full repaint of the screen.
    // At rows<=2 the row toggle would be a no-op (min size is 2) — toggle cols then.
    if (tab.ws.readyState === WebSocket.OPEN) {
      try {
        const rr = (c, r) => tab.ws.send(JSON.stringify({ type: 'resize', cols: c, rows: r }));
        if (term.rows > 2) { rr(term.cols, term.rows - 1); rr(term.cols, term.rows); }
        else { rr(Math.max(2, term.cols - 1), term.rows); rr(term.cols, term.rows); }
      } catch {}
    }
    term.focus();
  }
  const cur = tabs[idx];
  $('placeholder').style.display = 'none';
  $('t-detach').style.display = '';
  $('t-name').textContent = cur.name;
  const ss = findSession(cur.key);
  $('t-cwd').textContent = ss ? ss.cwd : '';
  markSeen(cur.key); // you're looking at it now — it no longer "needs you"
  renderNeedsYouBadge();
  // the survivor's session may already be gone from the poll payload (a refresh
  // landed, or it was killed from another device): the strip/tab-bar updates below
  // must still happen, so never let the badge tear down the switch
  if (ss) updateLocalBadge(ss);
  showTownSession(cur.key);
  renderTabs();
  if (view === 'list') renderChips(); // move the selection ring to the new tab now
  syncTermButtons();
}
function closeTab(idx) {
  if (idx < 0 || idx >= tabs.length) return;
  const tab = tabs[idx];
  tab.ws.onclose = null; // prevent setupTabClose from firing on intentional close
  try { tab.dataSub.dispose(); } catch {}
  try { tab.ws.close(); } catch {}
  tabs.splice(idx, 1);
  // adjust activeTab (detach() can't do this job — `active` is null in tab mode)
  settleActiveAfterRemoval(idx, activeTab === idx);
  renderTabs();
}

// After a tab is removed from `tabs`: if it was the selected one, move the
// selection to the neighbour at the same index (or tear the window down when the
// last one went) and mark `activeTab = -1` so switchTab does NOT early-return —
// the replacement tab has to be reconnected. Otherwise only shift the selection
// when the removed tab sat before it. Shared by setupTabClose's onclose and
// closeTab (an intentional close).
function settleActiveAfterRemoval(idx, wasSelected) {
  if (!wasSelected) {
    if (activeTab > idx) activeTab--;
    return;
  }
  const next = tabs.length > 0 ? Math.min(idx, tabs.length - 1) : -1;
  activeTab = -1; // sentinel: switchTab must NOT early-return — the replacement tab needs reconnecting
  if (next >= 0) switchTab(next);
  else resetTerminalWindow(); // the last tab went away
}
function renderTabs() {
  const bar = $('tabbar');
  if (!bar) return;
  if (tabs.length === 0) { bar.style.display = 'none'; return; }
  bar.style.display = 'flex';
  // reconcile in place (like renderChips)
  const existing = new Map();
  for (const child of bar.children) {
    if (child.dataset.tabIdx !== undefined) existing.set(parseInt(child.dataset.tabIdx), child);
  }
  const needed = new Set(tabs.map((_, i) => i));
  // update/add tabs
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    let el = existing.get(i);
    if (!el) {
      el = document.createElement('div');
      el.className = 'tab';
      el.dataset.tabIdx = i;
      const ind = document.createElement('span');
      ind.className = 'tab-indicator';
      const nm = document.createElement('span');
      nm.className = 'tab-name';
      nm.textContent = tab.name;
      const cl = document.createElement('span');
      cl.className = 'tab-close';
      cl.textContent = '×';
      cl.onclick = (e) => { e.stopPropagation(); closeTab(i); };
      el.append(ind, nm, cl);
      el.onclick = () => switchTab(i);
      bar.appendChild(el);
    }
    el.className = 'tab' + (i === activeTab ? ' active' : '') + (tab.wsDead ? ' dead' : '');
    el.querySelector('.tab-name').textContent = tab.name;
    el.title = tab.wsDead ? tab.key + ' — connection lost, click to reconnect' : tab.key;
  }
  // remove old tabs
  for (const [i, el] of existing) {
    if (!needed.has(i)) el.remove();
  }
}

function attach(key, opts) {
  const hidden = !!(opts && opts.hidden); // +New: attach but keep the window covered until the command has output
  // Split view owns session clicks: replace the split pane's session instead of
  // touching tabs/the main attach (split and tabs are mutually exclusive modes).
  if (splitTerm) {
    if (splitActive) {
      splitActive.ws.onclose = null;
      try { splitActive.dataSub.dispose(); } catch {}
      try { splitActive.ws.close(); } catch {}
      splitActive = null;
    }
    attachSplit(key);
    return;
  }
  // If tabs are open (and tab mode is on), use tab system instead of detaching/attaching
  if (tabsEnabled && tabs.length > 0) {
    const ti = openTab(key, opts);
    // +New boot flow: keep the modal on "starting…" until the command has visible output
    if (hidden && tabs[ti]) setupBootReveal(tabs[ti], findSession(key));
    renderTabs();
    return;
  }
  // No tabs yet — if there's an active session not in tabs, convert it to the first tab
  // so the new session opens as a second tab (user clicks another chip while one is open)
  if (tabsEnabled && active && active.key !== key) {
    const orig = active; // save before we clear it
    // Convert the existing active session into tab 0 (inactive — tab 1 will be
    // active). Its WS stays OPEN, gated by active=false; setupTabClose replaces
    // attach()'s onclose (which guards on active === st, now null, so it could
    // never fire correctly anyway). switchTab repaints it when clicked.
    orig.active = false;
    orig.tabIdx = 0;
    tabs.push(orig);
    setupTabClose(orig);
    active = null;
    term.reset(); // clear old content before new tab's tmux redraw
    // now create tab 1 directly (don't use openTab — it would deactivate tab 0)
    const s = findSession(key);
    const sessionName = (opts && opts.name) || (s ? s.name : key.split(':').pop());
    const host = (opts && opts.host) || (s ? s.host : 'localhost');
    const st1 = connectTerminal(key, host, sessionName, term, () => {
      if (activeTab === 1) { fitTerm(); term.focus(); }
    });
    st1.tabIdx = 1;
    st1.active = true;
    tabs.push(st1);
    setupTabClose(st1);
    activeTab = 1;
    markSeen(st1.key); // you're looking at it now — it no longer "needs you"
    renderNeedsYouBadge();
    updateLocalBadge(s);
    if (hidden) setupBootReveal(st1, s); // +New boot flow works in tab mode too
    // Town view: highlight the newly selected tab's desk immediately
    showTownSession(st1.key);
    renderTabs();
    syncTermButtons();
    return;
  }
  detach();
  const s = findSession(key);
  try { fit.fit(); } catch {} // sync xterm to the container so we can pass the real size
  // If the session is not found in the list (stale list — the server's background
  // re-poll hasn't landed yet right after a create), fall back to the explicit
  // host/name from opts, then to parsing the key. Using 'localhost' here would make
  // the WS attach to the wrong host ("unknown host").
  const sessionName = (opts && opts.name) || (s ? s.name : key.split(':').pop());
  const host = (opts && opts.host) || (s ? s.host : 'localhost');
  const st = connectTerminal(key, host, sessionName, term, () => {
    if (hidden) return; // +New boot: the window is revealed (and focused) later, not now
    fitTerm(); term.focus();
    // re-assert a few times: on slow/remote hosts the WS can open before the
    // container is painted, and the first focus() is then dropped by the browser
    for (const d of [60, 200, 500, 1000]) setTimeout(() => { if (active === st) term.focus(); }, d);
  });
  active = st;
  // the shortcut bar (⎋ Pg↑ Pg↓ ⌨) lights up the moment the ws is really open
  st.ws.addEventListener('open', () => { if (active === st) syncTermButtons(); });
  if (!hidden) {
    showTownSession(key);
    $('placeholder').style.display = 'none';
    $('t-detach').style.display = '';
    // no term.reset() here: detach() above already cleared the screen when a session
    // was active, and a fresh tmux attach full-redraws it when we come from a
    // closed/detached state — a second reset was redundant
    $('t-name').textContent = s ? `${displayName(s)}  [${s.host}:${s.name}]` : key;
    $('t-cwd').textContent = s ? s.cwd : '';
    updateLocalBadge(s);
  }
  markSeen(key); // you're looking at it now — it no longer "needs you"
  renderNeedsYouBadge();
  syncTermButtons();
  renderChips();

  st.ws.onclose = legacyWsClose(st, key);

  if (hidden) setupBootReveal(st, s);
}

// ws.onclose for a LEGACY (non-tab) attach: one session at a time, so the socket
// dying means the window detaches. Shared by attach() and setTabsEnabled(false)
// (which promotes a tab back to a plain attach and needs the same handler).
function legacyWsClose(st, key) {
  return (ev) => {
    if (active !== st) return;
    const wasBooting = !!(bootReveal && bootReveal.st === st);
    const sessionEnded = /session ended/i.test(ev.reason || '');
    const why = ev.reason ? ev.reason : 'detached — session still runs in tmux';
    detach(); // resets the terminal — the reason is written over the CLEAN screen (also cancels bootReveal)
    if (wasBooting) closeModal(modal); // don't leave the user on "starting…"
    if (sessionEnded) dropSession(key); // the tmux session is gone — kill its desk/chip now, not on the next poll
    term.write('\x1b[90m[' + why + ' — ' + key + ']\x1b[0m\r\n');
  };
}

function detach() {
  // If tabs are open, close the active tab instead of full detach
  if (tabs.length > 0) { closeTab(activeTab >= 0 ? activeTab : 0); return; }
  if (!active) return;
  if (bootReveal) { clearTimeout(bootReveal.timer); bootReveal = null; } // a hidden +New attach is being torn down
  try { active.dataSub.dispose(); } catch {}
  try { active.ws.close(); } catch {}
  active = null; // before the reset: syncTermButtons() reads `active` to hide the termbar buttons
  resetTerminalWindow();
}

// ---------- tab-mode toggle (Settings → "Session tabs") ----------
// Flip the pref, persist it, and — when turning OFF while tabs are open —
// collapse the tab bar to the selected tab as a plain (legacy) attach so the
// user never loses the session they're looking at. Turning ON is a no-op on
// state: the next chip click takes the tab path (converting `active` to tab 0).
function setTabsEnabled(on) {
  tabsEnabled = !!on;
  localStorage.setItem('pc.tabs', tabsEnabled ? '1' : '0');
  const el = $('cfg-tabs');
  if (el) el.checked = tabsEnabled;
  if (!tabsEnabled) collapseTabsToActive();
}
// Close every tab except the selected one and promote that one to the plain
// `active` attach. Reuses legacyWsClose so its socket-death handling matches a
// normal attach. If the kept tab's socket is dead (rate-limited / blipped), it's
// reconnected fresh — a dead socket can't be promoted.
function collapseTabsToActive() {
  if (tabs.length === 0) return;
  const keepIdx = (activeTab >= 0 && activeTab < tabs.length) ? activeTab : 0;
  // close the non-kept tabs (guard their onclose so setupTabClose can't react)
  for (let i = tabs.length - 1; i >= 0; i--) {
    if (i === keepIdx) continue;
    const t = tabs[i];
    t.ws.onclose = null;
    try { t.dataSub.dispose(); } catch {}
    try { t.ws.close(); } catch {}
  }
  const st = tabs[keepIdx];
  tabs = [];
  activeTab = -1;
  const bar = $('tabbar');
  if (bar) bar.style.display = 'none';
  // retire any rate-limit / blip toast — the tab UI it referred to is gone
  hideToast();
  // promote the kept tab to a plain attach
  st.active = true;
  if (!st.ws || st.wsDead || st.ws.readyState >= WebSocket.CLOSING) {
    // dead socket: reconnect fresh (tmux full-redraws on attach)
    try { st.dataSub.dispose(); } catch {}
    try { st.ws.close(); } catch {}
    term.reset();
    const fresh = connectTerminal(st.key, st.host, st.name, term, () => { fitTerm(); term.focus(); });
    fresh.active = true;
    fresh.ws.onclose = legacyWsClose(fresh, fresh.key);
    active = fresh;
  } else {
    st.ws.onclose = legacyWsClose(st, st.key);
    active = st;
  }
  // repaint the termbar header + badges (mirrors the tail of attach())
  const s = findSession(st.key);
  $('placeholder').style.display = 'none';
  $('t-detach').style.display = '';
  $('t-name').textContent = s ? `${displayName(s)}  [${s.host}:${s.name}]` : st.key;
  $('t-cwd').textContent = s ? s.cwd : '';
  updateLocalBadge(s);
  markSeen(st.key);
  renderNeedsYouBadge();
  showTownSession(st.key);
  syncTermButtons();
  renderChips();
}

// ---------- tmux windows: the strip above the terminal ----------
// A session is not a window: an agent usually lives in one of several (run, build,
// logs) and the only way to move used to be typing C-b n blind. The poll carries the
// windows (config "windows"), this draws them and switches by index. Switching does
// not reconnect: an attached client follows the session's ACTIVE window, so tmux
// repaints the same pty onto the chosen window.
let winBarSig = ''; // "key|i:name*" — skips redundant DOM work on every poll
function renderWinBar() {
  const bar = $('winbar');
  const c = splitActive || currentConn();
  const s = c ? findSession(c.key) : null;
  const wins = s && Array.isArray(s.windows) ? s.windows : null;
  $('t-new-win').style.display = wins ? '' : 'none';
  // one window is not a choice: no strip at all (the ＋ in the header still lets you
  // make a second one, and the strip appears on the next poll)
  const show = !!(c && wins && wins.length > 1);
  const sig = show ? 'W|' + c.key + '|' + wins.map((w) => w.i + ':' + w.name + (w.active ? '*' : '')).join(',') : '-';
  if (sig === winBarSig) return;
  winBarSig = sig;
  if (!show) { bar.style.display = 'none'; bar.textContent = ''; return; }
  bar.style.display = '';
  bar.textContent = '';
  for (const w of wins) {
    const b = document.createElement('button');
    b.className = 'win';
    if (w.active) b.classList.add('active');
    b.textContent = `${w.i}:${w.name || 'window'}`;
    b.title = `tmux window ${w.i}: ${w.name}${w.active ? ' (current)' : ''}`;
    b.onclick = () => selectWin(s, w.i);
    bar.append(b);
  }
}
async function selectWin(s, i) {
  // optimistic: move the highlight now, tmux repaints the terminal in the same trip
  if (Array.isArray(s.windows)) for (const w of s.windows) w.active = w.i === i;
  winBarSig = '';
  renderWinBar();
  const { ok, d } = await api(`/api/sessions/${encodeURIComponent(s.host)}/${encodeURIComponent(s.name)}/select-window`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ index: i }),
  });
  if (!ok) { showToast(d.error || 'could not switch window'); winBarSig = ''; refresh(); }
}
async function newWindow() {
  const c = splitActive || currentConn();
  const s = c && findSession(c.key);
  if (!s) return;
  const { ok, d } = await api(`/api/sessions/${encodeURIComponent(s.host)}/${encodeURIComponent(s.name)}/windows`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  if (!ok) { showToast(d.error || 'could not create a window'); return; }
  showToast(`new window in ${displayName(s)}${d.index != null ? ' (window ' + d.index + ')' : ''}`);
  winBarSig = '';
  await refresh(); // the poll returns the new window (the host cache was invalidated)
}

function syncTermButtons() {
  // Termbar buttons that only make sense per view: split view is a List-view
  // feature (the Town floating window is too small for two panes — the ⤢ icon
  // is hidden there), fullscreen only makes sense in Town (List is already
  // full-area). Called from attach/detach/setView so the buttons track the view.
  const inTown = view === 'town' && !!townView;
  const conn = currentConn();
  // split view stays exclusive to the non-tab attach: tabs are themselves a
  // multi-session mode, and split moves the shared xterm into a pane
  $('t-split').style.display = inTown ? 'none' : (active ? '' : 'none');
  $('t-full').style.display = inTown && conn ? '' : 'none';
  // The phone shortcuts only work against a live attach — dim them instead of
  // letting taps silently do nothing (the classic "sometimes it doesn't work").
  const ready = !!(conn && conn.ws && conn.ws.readyState === WebSocket.OPEN);
  for (const id of ['btn-esc', 'btn-pgup', 'btn-pgdn', 'btn-keys']) $(id).disabled = !ready;
  // The Space view's map ⌨ is only a forwarder to #btn-keys, so it must report the
  // same state: without an attached terminal the palette has nowhere to send keys
  // and the forwarded click is swallowed (it looked live and did nothing).
  const tk = $('town-keys');
  if (tk) {
    tk.setAttribute('aria-disabled', ready ? 'false' : 'true');
    tk.title = ready
      ? 'Keys: special palette + virtual keyboard'
      : 'Keys: attach a session first (click a desk or a session chip)';
  }
  // drives the floating shortcut bar of the Town view on touch devices (CSS)
  document.body.classList.toggle('attached', !!conn);
  renderWinBar(); // windows follow the focused pane (attach / tab switch / split / detach)
}

// Town view: the floating terminal window belongs to the session `key`. Shared by
// every attach path (chip, desk, tab open/switch, split) and the two teardown paths,
// so the window's placement, the red active-desk outline and the town redraw all
// follow the same rule: only when Space view is the live view.
function showTownSession(key) {
  if (view === 'town' && townView) {
    $('termwin').classList.add('attached');
    townView.activeKey = key;
    townView.needsRedraw = true;
  }
}
function clearTownSession() {
  if (view === 'town' && townView) {
    $('termwin').classList.remove('attached');
    townView.activeKey = null;
    townView.needsRedraw = true;
  }
}

// The connection currently driving the terminal window: the non-tab `active`
// session, or the active tab. Shared by syncTermButtons/otherAttached so the
// termbar buttons and the "other clients" badge track tab mode too.
function currentConn() {
  if (active) return active;
  return (activeTab >= 0 && activeTab < tabs.length) ? tabs[activeTab] : null;
}
// Is this session key the one currently shown in the terminal window? Works in
// both modes (non-tab `active` and tab selection) — chips/desks use it for the
// selection highlight, which must follow the SELECTED TAB, not just `active`.
function isKeyActive(key) {
  const conn = currentConn();
  return !!(conn && conn.key === key);
}

// tmux counts our own web client once its ws is open; subtract it to get the number of
// OTHER clients attached (shared by the chip tooltip and the "also attached" badge).
// Tab mode keeps background tabs' sockets OPEN, so check every live tab connection
// (tabs dedupe by key, so at most one of them matches), not just the active one.
function otherAttached(s) {
  const k = keyOf(s.host, s.name);
  const live = (c) => c && c.key === k && c.ws && !c.wsDead && c.ws.readyState === WebSocket.OPEN;
  let selfAttached = live(active);
  if (!selfAttached) { for (const t of tabs) { if (live(t)) { selfAttached = true; break; } } }
  return s.attached - (selfAttached ? 1 : 0);
}

function updateLocalBadge(s) {
  const others = otherAttached(s);
  const el = $('t-local');
  if (others > 0) { el.textContent = `● ${others} other client${others > 1 ? 's' : ''} attached`; el.style.display = 'inline'; }
  else el.style.display = 'none';
}

// ---------- split view ----------
// Split and tabs are mutually exclusive multi-session modes:
// - openSplit() closes any open tabs first (defensive — the ⤢ button is hidden
//   in tab mode since syncTermButtons only shows it for a non-tab `active`)
// - while a split is open, session clicks always feed the split pane (attach()
//   routes to attachSplit, replacing the pane's session once it's filled)
function openSplit() {
  if (splitActive || splitTerm) return; // already split
  // close any open tabs — their WS would otherwise keep writing to the shared
  // xterm once it moves into pane 1
  while (tabs.length > 0) closeTab(tabs.length - 1);
  // hide tab bar — split already provides multi-session
  const tabbar = $('tabbar');
  if (tabbar) tabbar.style.display = 'none';
  const wrap = $('termwrap');
  wrap.classList.add('split');

  // move existing terminal into a pane
  const pane1 = document.createElement('div');
  pane1.className = 'split-pane';
  pane1.dataset.pane = '1';
  const h1 = document.createElement('div');
  h1.className = 'split-header';
  // build via DOM (textContent), NOT innerHTML: the title can be a cwd basename
  // (displayName for a bare-numeric tmux name) that may contain HTML — innerHTML
  // would run it (CSP allows inline scripts), and an in-origin XSS can read the
  // one-use CSRF token from GET /api/config and rewrite config / disable 2FA.
  const h1span = document.createElement('span');
  h1span.textContent = $('t-name').textContent;
  const h1btn = document.createElement('button');
  h1btn.title = 'Close pane';
  h1btn.textContent = '✕';
  h1btn.onclick = () => closeSplitView();
  h1.append(h1span, h1btn);
  pane1.appendChild(h1);
  wrap.insertBefore(pane1, $('term'));
  pane1.appendChild($('term'));

  // create second terminal
  const pane2 = document.createElement('div');
  pane2.className = 'split-pane';
  pane2.dataset.pane = '2';
  const h2 = document.createElement('div');
  h2.className = 'split-header';
  h2.innerHTML = '<span>select session</span><button title="Close pane">✕</button>';
  h2.querySelector('button').onclick = () => closeSplitView();
  pane2.appendChild(h2);
  const div2 = document.createElement('div');
  div2.className = 'fit';
  pane2.appendChild(div2);
  wrap.appendChild(pane2);

  // theme-aware split terminal colors (single source of truth: TERM_THEMES)
  splitTerm = new Terminal({
    fontFamily: 'Cascadia Code, Fira Code, Menlo, Consolas, monospace',
    fontSize: 13,
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 5000,
    theme: getTermTheme(getTheme()),
  });
  splitFit = new FitAddon.FitAddon();
  splitTerm.loadAddon(splitFit);
  splitTerm.open(div2);
  // resize split terminal to fill pane
  try {
    splitFit.fit();
  } catch {}
  splitTerm.write('\x1b[90mselect a session to attach to this pane\x1b[0m\r\n');

  // highlight chips to indicate split mode (exclude currently active session)
  const activeKey = active ? active.key : null;
  document.querySelectorAll('.chip').forEach(c => {
    if (c.dataset.key !== activeKey) c.classList.add('split-select');
  });
}

// Single teardown for split view, shared by the two pane close buttons and the
// split toggle. Moves the main terminal back out of its pane, closes the split
// websocket, disposes the split terminal, and restores the original layout.
function closeSplitView() {
  if (!splitActive && !splitTerm) return;
  const wrap = $('termwrap');
  wrap.classList.remove('split');
  wrap.style.gridTemplateColumns = '';
  // show tab bar again (tabs are available when split is closed)
  const tabbar = $('tabbar');
  if (tabbar && tabs.length > 0) tabbar.style.display = 'flex';

  // move the main terminal back out of its pane
  const pane1 = wrap.querySelector('.split-pane[data-pane="1"]');
  if (pane1) {
    wrap.insertBefore($('term'), pane1);
    pane1.remove();
  }

  // close the split websocket + dispose the split terminal
  if (splitActive) {
    try { splitActive.dataSub.dispose(); } catch {}
    try { splitActive.ws.close(); } catch {}
    splitActive = null;
  }
  if (splitTerm) {
    splitTerm.dispose();
    splitTerm = null;
  }
  splitFit = null;

  // remove any remaining panes, clear chip highlighting, re-fit
  wrap.querySelectorAll('.split-pane').forEach(p => p.remove());
  document.querySelectorAll('.chip').forEach(c => c.classList.remove('split-select'));
  fitTerm();
}

function attachSplit(key) {
  if (!splitTerm) return;
  const s = findSession(key);
  if (!s) return;

  const st = connectTerminal(key, s.host, s.name, splitTerm, () => {
    splitTerm.focus();
    // re-assert a few times (same as the primary terminal)
    for (const d of [60, 200, 500, 1000]) setTimeout(() => { if (splitActive === st) splitTerm.focus(); }, d);
    // resize split terminal to fill pane
    try { splitFit.fit(); } catch {}
  });
  splitActive = st;

  splitTerm.reset();
  splitTerm.write(`\x1b[90m[attaching to ${s.host}:${s.name}]\x1b[0m\r\n`);

  st.ws.onclose = (ev) => {
    if (splitActive !== st) return;
    splitTerm.write(`\x1b[90m[${ev.reason || 'detached'}]\x1b[0m\r\n`);
  };

  // update split pane header
  const panes = document.querySelectorAll('.split-pane');
  for (const p of panes) {
    if (p.dataset.pane === '2') {
      p.querySelector('.split-header span').textContent = `${s.host}:${s.name}`;
      break;
    }
  }

  // clear split-select highlighting
  document.querySelectorAll('.chip').forEach(c => c.classList.remove('split-select'));
}

$('t-split').onclick = () => {
  if (splitTerm) {
    closeSplitView();
  } else {
    openSplit();
  }
};

// Fullscreen toggle (Town view): the floating terminal window fills the area
// under the header, xterm re-fits to the new size. Used by the ⛶ button and by
// a double-click on the title bar (see the termwin move block below).
function toggleFullscreen() {
  const win = $('termwin');
  const fs = win.classList.toggle('fs');
  $('t-full').title = fs ? 'Exit fullscreen' : 'Fullscreen (the terminal window fills the screen)';
  setTimeout(fitTerm, 50);
}
$('t-full').onclick = toggleFullscreen;

// ---------- Town view: move & resize the floating terminal window ----------
// The CSS parks the window with right/bottom; the first move or resize
// converts it to explicit left/top (relative to #main, its offset parent).
// Moving: drag the termbar (buttons excluded). Resizing: drag the corner
// grip. Both are clamped so the window can't be lost off-screen, and both
// are inactive on phones (the window is a fullscreen sheet there).
// setView() clears the inline styles while the List view is showing (and
// restores them on the way back) — see townWinGeo there.
let townWinGeo = null;
(function () {
  const win = $('termwin'), bar = $('termbar'), grip = $('term-resize');
  const phone = () => matchMedia('(max-width: 640px)').matches;
  const usable = () => view === 'town' && !!townView && win.classList.contains('attached') && !phone();
  const area = () => $('main').getBoundingClientRect(); // work area under the header
  // keep the window inside the work area; if it is bigger than the area,
  // pin it to the bottom-right corner so the resize grip stays reachable
  const clampLT = (x, y) => {
    const a = area(), w = win.offsetWidth, h = win.offsetHeight;
    const cx = w > a.width ? a.width - w : Math.min(Math.max(x, 0), a.width - w);
    const cy = h > a.height ? a.height - h : Math.min(Math.max(y, 0), a.height - h);
    return [cx, cy];
  };
  const toLT = () => {
    if (win.style.left) return;
    const r = win.getBoundingClientRect(), a = area();
    win.style.left = (r.left - a.left) + 'px';
    win.style.top = (r.top - a.top) + 'px';
    win.style.right = 'auto';
    win.style.bottom = 'auto';
  };
  window.termwinClamp = () => { // also called on viewport resize
    if (!usable() || !win.style.left || win.classList.contains('fs')) return;
    const [x, y] = clampLT(parseFloat(win.style.left) || 0, parseFloat(win.style.top) || 0);
    win.style.left = x + 'px';
    win.style.top = y + 'px';
  };

  let drag = null;
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !usable() || e.target.closest('button')) return;
    // Delay any style change (exit-fullscreen / toLT) until the pointer moves,
    // so a stationary double-click can toggle fullscreen with no side effects.
    const r = win.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, floated: false };
    try { bar.setPointerCapture(e.pointerId); } catch {}
    bar.classList.add('dragging');
    e.preventDefault();
  });
  bar.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.floated) {
      drag.floated = true;
      if (win.classList.contains('fs')) { // dragging out of fullscreen: float from the grab
        win.classList.remove('fs');
        $('t-full').title = 'Fullscreen (the terminal window fills the screen)';
        toLT();
        const r = win.getBoundingClientRect(); // geometry just changed — re-anchor under the cursor
        drag.dx = e.clientX - r.left;
        drag.dy = e.clientY - r.top;
        const [x, y] = clampLT(e.clientX - area().left - drag.dx, e.clientY - area().top - drag.dy);
        win.style.left = x + 'px';
        win.style.top = y + 'px';
        return;
      }
      toLT();
    }
    const [x, y] = clampLT(e.clientX - area().left - drag.dx, e.clientY - area().top - drag.dy);
    win.style.left = x + 'px';
    win.style.top = y + 'px';
  });
  const endDrag = (e) => {
    if (!drag) return;
    drag = null;
    bar.classList.remove('dragging');
    try { bar.releasePointerCapture(e.pointerId); } catch {}
  };
  bar.addEventListener('pointerup', endDrag);
  bar.addEventListener('pointercancel', endDrag);
  // Double-click the title bar toggles fullscreen (same as ⛶). `click.detail`
  // is used instead of `dblclick` so the drag handlers' preventDefault() can't
  // swallow it, and buttons in the bar (⛶/✕/⤢) are excluded.
  bar.addEventListener('click', (e) => {
    if (e.detail !== 2 || e.button !== 0 || !usable() || e.target.closest('button')) return;
    toggleFullscreen();
  });

  let rs = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !usable() || win.classList.contains('fs')) return;
    toLT();
    const r = win.getBoundingClientRect();
    rs = { x: e.clientX, y: e.clientY, w: r.width, h: r.height };
    try { grip.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  grip.addEventListener('pointermove', (e) => {
    if (!rs) return;
    const a = area();
    // grow/shrink within the space left of the window's current position,
    // so the window never grows past the work area (the grip follows the
    // cursor until it hits the area edge)
    const posL = parseFloat(win.style.left) || 0, posT = parseFloat(win.style.top) || 0;
    win.style.width = Math.min(Math.max(rs.w + (e.clientX - rs.x), 320), Math.max(320, a.width - posL)) + 'px';
    win.style.height = Math.min(Math.max(rs.h + (e.clientY - rs.y), 200), Math.max(200, a.height - posT)) + 'px';
    fitTerm(); // immediate xterm reflow; the tmux resize send is throttled inside
  });
  const endResize = (e) => {
    if (!rs) return;
    rs = null;
    try { grip.releasePointerCapture(e.pointerId); } catch {}
    fitTerm();
  };
  grip.addEventListener('pointerup', endResize);
  grip.addEventListener('pointercancel', endResize);
})();

// ---------- display names: explicit tmux name, else cwd basename (disambiguated per host) ----------
// A bare-numeric name is tmux's default ("0", "1", …) — anonymous, so the cwd
// basename stands in. Any other name was chosen (✎ rename, +New) → shown as-is,
// so a rename is visible on the chip.
function cwdParts(s) { return s.cwd.split('/').filter(Boolean); }
const labelOf = (s) => (/^[0-9]+$/.test(s.name) ? (cwdParts(s).pop() || s.name) : s.name);
function displayName(s) {
  const selfKey = keyOf(s.host, s.name);
  const siblings = (hostSessionsLookup && hostSessionsLookup.get(s.host)) || (hosts.find((h) => h.name === s.host) || { sessions: [] }).sessions;
  // compare by key, not object identity (chipEl receives copies of the session objects)
  const collides = (pred) => siblings.some((x) => keyOf(s.host, x.name) !== selfKey && pred(x));
  const base = labelOf(s);
  if (!collides((x) => labelOf(x) === base)) return base;
  // label collision: add the parent dir
  let label = cwdParts(s).slice(-2).join('/') || s.name;
  if (collides((x) => (cwdParts(x).slice(-2).join('/') || x.name) === label)) {
    label += ` (#${s.name})`; // still colliding: show the tmux session name
  }
  return label;
}

// host connection state → short label for the chip tooltip
const stateLabel = (hs) => hs === 'slow' ? 'connected (slow)' : hs === 'offline' ? 'host offline' : 'connected';
// "running 2h 14m" from the session's created epoch (host clock). '' when unknown
// (created 0 — a tmux without #{session_created}) or when the host clock is behind.
function runningFor(s) {
  if (!s.created) return '';
  let sec = Math.floor(Date.now() / 1000) - s.created;
  if (sec < 0) sec = 0;
  if (sec < 60) return 'running ' + sec + 's';
  const m = Math.floor(sec / 60);
  if (m < 60) return 'running ' + m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return 'running ' + h + 'h ' + (m % 60) + 'm';
  return 'running ' + Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
}
// chip tooltip: host · state · tmux name · cwd (+ other clients, + active, + uptime)
const chipTitle = (s, hostState, others) =>
  `${s.host}: ${stateLabel(hostState)} · tmux: ${s.name} · ${s.cwd}` +
  (others > 0 ? ` · ${others} other client(s) attached` : '') + (s.activity ? ' · active' : '') +
  (runningFor(s) ? ' · ' + runningFor(s) : '');

// rename a session (tmux rename-session). If it's the one we're attached to, the WS
// keeps working (tmux clients follow the session, not its name) — just re-point the
// client's identity so the chip highlight + termbar track the new name.
// In-page modal, not prompt(): native dialogs are unreliable on phones (iOS/PWA
// quirks, blocked popups) and inconsistent with the rest of the UI.
let rnKey = null;
function openRename(key) {
  const s = findSession(key);
  if (!s) return;
  rnKey = key;
  $('rn-err').textContent = '';
  // pre-fill with the chip's label — the name the user sees and edits
  $('rn-name').value = displayName(s);
  openModal($('rn-bg'));
  $('rn-name').focus();
  $('rn-name').select();
}
async function doRename() {
  const s = findSession(rnKey);
  if (!s) return;
  const name = $('rn-name').value.trim();
  if (!name || name === s.name) return;
  if (!NAME_RE.test(name)) { $('rn-err').textContent = NAME_ERR; return; }
  $('rn-err').textContent = 'renaming…';
  const wasActive = !!(active && active.key === rnKey);
  const { ok, d } = await api('/api/sessions/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: s.host, from: s.name, to: name }) });
  if (!ok) { showErr($('rn-err'), d); return; }
  closeModal($('rn-bg'));
  if (wasActive) {
    active.key = keyOf(s.host, name);
    active.name = name;
    $('t-name').textContent = `${name}  [${s.host}:${name}]`;
  }
  renderChips();
  refresh(); // reconciles the chip list (old name gone, new name present)
}
wireModal($('rn-bg'), { cancel: $('rn-cancel'), ok: $('rn-ok'), doOk: doRename });
$('rn-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') doRename(); });

// ---------- scrollback peek (GET /api/sessions/:host/:name/capture) ----------
// Reading a session used to mean attaching to it, which is a real `tmux attach`:
// the pane is resized to the browser's window and the program repaints. So "did it
// finish? what did it print?" could not be answered without disturbing the session.
// The peek reads the pane's scrollback server-side (capture-pane, no pty, no tmux
// client) and shows it in a plain <pre>. Attach is one button away when you really
// mean to take over.
let peekKey = null;
let peekLines = 100; // grows by 200 per "← more" click, server clamps to 2000

function peekTitle(s) {
  return `${s.host}:${s.name}`;
}

function openPeek(key) {
  const s = findSession(key);
  if (!s) return;
  peekKey = key;
  peekLines = 100;
  $('peek-title').textContent = `Peek — ${peekTitle(s)}`;
  $('peek-meta').textContent = '';
  $('peek-text').textContent = '';
  $('peek-err').textContent = '';
  openModal($('peek-bg'));
  loadPeek();
}

async function loadPeek() {
  const s = findSession(peekKey);
  if (!s) { $('peek-err').textContent = 'session is gone'; return; }
  const key = peekKey;
  $('peek-err').textContent = 'reading…';
  const { ok, d } = await api(`/api/sessions/${encodeURIComponent(s.host)}/${encodeURIComponent(s.name)}/capture?lines=${peekLines}`);
  if (peekKey !== key) return; // the modal was retargeted while this was in flight
  if (!ok) { showErr($('peek-err'), d); return; }
  $('peek-err').textContent = '';
  const text = typeof d.text === 'string' ? d.text : '';
  $('peek-text').textContent = text || '(pane is empty)';
  // scroll to the bottom: the newest output is what you came for
  const pre = $('peek-text');
  pre.scrollTop = pre.scrollHeight;
  const n = text ? text.split('\n').length : 0;
  $('peek-meta').textContent = `last ${d.lines} lines · ${n} shown${d.lines >= 2000 ? ' · scrollback limit' : ''} · read-only`;
}

{
  // peekKey must be cleared on every close path (the in-flight loadPeek() checks it)
  const closePeek = wireModal($('peek-bg'), { cancel: $('peek-close'), onClose: () => { peekKey = null; } });
  $('peek-refresh').onclick = () => loadPeek();
  $('peek-more').onclick = () => { peekLines = Math.min(2000, peekLines + 200); loadPeek(); };
  $('peek-attach').onclick = () => {
    const key = peekKey;
    closePeek();
    if (key) attach(key); // peek is read-only; this is the explicit "take over"
  };
}

// ---------- kill session (DELETE /api/sessions/:host/:name) ----------
// The dashboard could attach and rename but never kill: housekeeping meant typing
// `tmux kill-session` in a shell. A confirm modal (not confirm()) for the same
// reasons as rename — native dialogs are unreliable on phones — and because the
// consequence needs spelling out: killing a session also drops every OTHER client
// attached to it (their pty exits with 'session ended').
let killKey = null;
function openKill(key) {
  const s = findSession(key);
  if (!s) return;
  killKey = key;
  $('kill-err').textContent = '';
  // otherAttached() subtracts our own live ws, so this is the number of viewers we
  // are about to disconnect (0 = nobody but us, or nobody at all)
  const others = otherAttached(s);
  const what = $('kill-what');
  what.textContent = ''; // textContent, never innerHTML — the name/cwd are user data
  const line1 = document.createElement('div');
  line1.append('Kill ');
  const code = document.createElement('code');
  code.textContent = displayName(s);
  line1.append(code, ' on ');
  const hostEl = document.createElement('code');
  hostEl.textContent = s.host;
  line1.append(hostEl, '?');
  what.append(line1);
  const line2 = document.createElement('div');
  line2.className = 'warn';
  line2.textContent = others > 0
    ? `tmux kill-session — ${others} other client${others > 1 ? 's are' : ' is'} attached and will be disconnected. Unsaved work in the pane is lost.`
    : 'tmux kill-session — unsaved work in the pane is lost.';
  what.append(line2);
  openModal($('kill-bg'));
  $('kill-cancel').focus(); // safe default: killing is destructive, never pre-focus the ✕
}
async function doKill() {
  const s = findSession(killKey);
  if (!s) { closeModal($('kill-bg')); return; }
  const key = killKey;
  $('kill-err').textContent = 'killing…';
  const { ok, d } = await api(`/api/sessions/${encodeURIComponent(s.host)}/${encodeURIComponent(s.name)}`, { method: 'DELETE' });
  if (!ok) { showErr($('kill-err'), d); return; }
  closeModal($('kill-bg'));
  // our own pty dies server-side; the terminal must not stay pointed at a dead session.
  // Closing it here also closes legacy attach/tabs on it, which is what the user asked for.
  if (active && active.key === key) detach();
  for (const t of tabs.slice()) if (t.key === key) closeTab(tabs.indexOf(t));
  if (splitActive && splitActive.key === key) closeSplitView();
  dropSession(key); // optimistic: hide its chip/desk now, not on the next poll
  renderChips();
  showToast(`killed ${s.host}:${s.name}`);
}
wireModal($('kill-bg'), { cancel: $('kill-cancel'), ok: $('kill-ok'), doOk: doKill });

// ---------- rendering: one section per host (automatic, no manual grouping) ----------
// Reconcile in place: a full rebuild every 5 s poll (any field change, e.g. one
// session's activity flag, would trigger it) resets hover/scroll and can eat a click
// mid-rebuild. Existing chips are updated by key (host+name); only added/removed
// sessions and hosts create or remove DOM nodes.
const FLASH_SVG = '<svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true"><path d="M11 21h-1l1-7H7.5c-.86 0-.91-.28-.71-.61l.07-.12C8.48 10.94 10.42 7.54 13 3h1l-1 7h3.5c.49 0 .56.33.47.51l-.07.15C12.96 17.55 11 21 11 21z" fill="var(--amber)"/></svg>';
// Is a terminal open on this session right now? `active` is the legacy single terminal
// AND the first one in tabs mode (it only becomes a tab when a second one is opened), so
// all three places have to be checked — you are looking at the session in any of them.
const isWatched = (key) => (!!active && active.key === key)
  || tabs.some((t) => t.key === key)
  || (!!splitActive && splitActive.key === key);
// You are looking at this session now → it is acknowledged and no longer "needs you".
// Dropping `armed` is what keeps the attach repaint from re-flagging it: tmux repaints
// the whole pane on attach, which reads as "activity" for one activity window, and we
// must not mistake our own look for the agent working again.
function markSeen(key) {
  needsYou.delete(key);
  needsYouAck.add(key);
  needsYouArmed.delete(key);
}
// Derive the "needs you" set from the session state (runs every poll, before the view
// renders, so List and Space both see a fresh set): idle now + not acknowledged.
function updateNeedsYou() {
  // a session that is idle now and that you have not looked at is flagged
  const before = new Set(needsYou); // diffed at the end: only NEW flags notify
  const seen = new Set();
  const blind = new Set(); // hosts we could not list this poll → keep their marks
  for (const h of hosts) {
    if (h.state === 'offline' || h.state === 'slow') blind.add(h.name);
    for (const s of h.sessions || []) {
      const key = keyOf(h.name, s.name);
      seen.add(key);
      if (isWatched(key)) { markSeen(key); continue; } // you're looking at it
      if (s.activity) {
        // working. If we saw it idle after the acknowledgement, this is work you have
        // not seen → un-acknowledge, so its next settle asks for you again.
        if (needsYouArmed.has(key)) { needsYouAck.delete(key); needsYouArmed.delete(key); }
        needsYou.delete(key);
      } else {
        needsYouArmed.add(key);                            // idle for real
        if (!needsYouAck.has(key)) needsYou.add(key);      // …and you haven't seen it yet
      }
    }
  }
  // prune what no longer exists (a host that is merely offline keeps its marks, so a
  // blip does not turn every idle session on that host back into "needs you")
  for (const set of [needsYou, needsYouAck, needsYouArmed]) {
    for (const k of set) {
      if (seen.has(k)) continue;
      if (!blind.has(k.slice(0, k.indexOf(':')))) set.delete(k);
    }
  }
  if (!needsYou.size && filterNeedsYou) filterNeedsYou = false; // nothing left to filter to
  notifyNewNeeds(before, seen); // "an agent settled while you were elsewhere"
}
// Header badge: count of awaiting-input sessions; click toggles the list filter.
function renderNeedsYouBadge() {
  const el = $('needs-you');
  const n = needsYou.size;
  el.textContent = n ? `🔔 ${n}` : '🔔';
  el.classList.toggle('off', n === 0);
  el.classList.toggle('on', filterNeedsYou);
  el.title = n
    ? `${n} session${n > 1 ? 's' : ''} idle and waiting for your input — click to ${filterNeedsYou ? 'show all' : 'filter the list'}`
    : 'No session is waiting for your input';
}
// ---------- notifications: "a session settled, come look" ----------
// The 🔔 badge is the best signal this dashboard has, and it is invisible when the
// tab is in the background — which is precisely when a tmux dashboard earns its
// keep (the agent keeps working while you do something else). This fires one
// capped Notification per newly-idle session, only while the tab is hidden and
// only after an explicit opt-in in ⚙ (the permission prompt needs a user gesture,
// and a dashboard that pops notifications uninvited is worse than none).
let notifyEnabled = localStorage.getItem('pc.notify') === '1';
const NOTIFY_MAX_PER_POLL = 3;      // a fleet of settled agents must not storm the tray
const NOTIFY_GAP_MS = 60000;        // per session: no re-notify within a minute
const NOTIFY_BG_POLL_MS = 15000;    // background poll cadence while notifications are on
const notifyLast = new Map();       // key → last notified (epoch ms), pruned with the sessions
async function setNotify(on) {
  const el = $('cfg-notify');
  const off = (why) => {
    notifyEnabled = false;
    try { localStorage.setItem('pc.notify', '0'); } catch {}
    if (el) el.checked = false;
    if (why) showToast(why);
  };
  if (!on) { off(''); return; }
  if (typeof Notification === 'undefined') { off('notifications are not available in this browser'); return; }
  let perm = Notification.permission;
  if (perm === 'default') {
    // the change handler is a user gesture, so the prompt is allowed here
    try { perm = await Notification.requestPermission(); } catch { perm = 'denied'; }
  }
  // denied (or dismissed → stays 'default') means we must not pretend it is on
  if (perm !== 'granted') { off(perm === 'denied' ? 'notifications blocked — allow them in the site settings' : 'notifications not granted'); return; }
  notifyEnabled = true;
  try { localStorage.setItem('pc.notify', '1'); } catch {}
  if (el) el.checked = true;
  showToast('notifications on — you will be told when a session waits for input');
}
// Fire only for sessions that JUST became "needs you" (a set difference), so a
// stable idle session never re-notifies on every poll.
function notifyNewNeeds(before, seen) {
  if (!notifyEnabled || !document.hidden) return; // the 🔔 is enough when you're here
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  for (const k of notifyLast.keys()) if (!seen.has(k)) notifyLast.delete(k); // hygiene
  const now = Date.now();
  let sent = 0;
  for (const key of needsYou) {
    if (before.has(key)) continue;
    const at = notifyLast.get(key) || 0;
    if (now - at < NOTIFY_GAP_MS) continue;
    if (sent >= NOTIFY_MAX_PER_POLL) break;
    const s = findSession(key);
    if (!s) continue;
    notifyLast.set(key, now);
    sent++;
    try {
      const n = new Notification(`${displayName(s)} — waiting for you`, {
        body: `${s.host} · ${s.cwd || 'no cwd'}\nidle and ready for input`,
        // tag collapses updates for the same session instead of stacking a tray full;
        // the strings are all user data (name/cwd) — never interpreted as markup
        tag: 'wh-' + key,
        renotify: false,
      });
      n.onclick = () => { try { window.focus(); } catch {} if (findSession(key)) attach(key); n.close(); };
    } catch { /* some platforms refuse the constructor — never break the poll */ }
  }
}

// ---------- host visibility (👁): one switch for both views ----------
// list used to have no way to get a quiet host out of the way short of editing
// config.json, while Space view could already hide an office with the eye in its
// ORBITAL SESSIONS manifest. Same intent, so same state: `hiddenHosts` lives on
// TownView (which owns the `pc.hiddenHosts` key), and both views read and write
// it through here. Hidden is a VIEW filter only — the host keeps polling and its
// sessions stay reachable from Space view, so this can never lock you out.
function hiddenHostsSet() {
  if (townView) return townView.hiddenHosts; // the map is the owner (single source)
  try { const a = JSON.parse(localStorage.getItem('pc.hiddenHosts') || '[]'); return new Set(Array.isArray(a) ? a : []); } catch { return new Set(); }
}
const isHostHidden = (name) => hiddenHostsSet().has(name);
function setHostHidden(name, hidden) {
  if (townView) { townView.setHostVisible(name, !hidden); return; }
  // no art bundle (TownView missing): keep the same key so Space view agrees when it loads
  const s = hiddenHostsSet();
  if (hidden) s.add(name); else s.delete(name);
  try { localStorage.setItem('pc.hiddenHosts', JSON.stringify([...s])); } catch {}
}
// Per-host row in the 👁 popup: the row itself is the toggle (a hidden row stays,
// dimmed and struck through, exactly like the manifest).
function renderHostVisList() {
  const box = $('hv-rows');
  if (!box) return;
  box.textContent = '';
  if (!hosts.length) {
    const none = document.createElement('div');
    none.className = 'hv-row off';
    none.textContent = 'no host yet';
    box.append(none);
    return;
  }
  for (const h of hosts) {
    const off = isHostHidden(h.name);
    const b = document.createElement('button');
    b.className = 'hv-row' + (off ? ' off' : '');
    b.setAttribute('aria-pressed', off ? 'false' : 'true');
    b.title = off ? `show ${h.name} in the views again` : `hide ${h.name} from the views (it keeps running and polling)`;
    const eye = document.createElement('span');
    eye.className = 'hv-eye';
    eye.setAttribute('aria-hidden', 'true');
    eye.textContent = '👁';
    const nm = document.createElement('span');
    nm.className = 'hv-name';
    nm.textContent = h.name; // user data: textContent, never innerHTML
    const st = document.createElement('span');
    st.className = 'hv-state';
    const n = (h.sessions || []).length;
    st.textContent = h.enabled === false ? 'disabled'
      : (h.state === 'ok' ? `${n} session${n === 1 ? '' : 's'}` : h.state);
    b.append(eye, nm, st);
    b.onclick = () => { setHostHidden(h.name, !off); refreshHostVis(); };
    box.append(b);
  }
}
// Re-apply the filter everywhere the visibility is visible: the popup rows, the
// List chips, the empty-state hint, and (through setHostVisible) the map itself.
function refreshHostVis() {
  renderHostVisList();
  renderChips();
}
const allHostsHidden = () => hosts.length > 0 && hosts.every((h) => isHostHidden(h.name));
{
  wireModal($('hv-bg'), { cancel: $('hv-close') }); // no ok button: the 👁 popup acts and stays open
  $('hostvis').onclick = () => { renderHostVisList(); openModal($('hv-bg')); };
  $('hv-all').onclick = () => {
    for (const h of hosts) setHostHidden(h.name, false);
    refreshHostVis();
    showToast('all hosts shown');
  };
}

function renderChips() {
  const box = $('hosts');
  hostSessionsLookup = new Map(hosts.map((h) => [h.name, h.sessions]));
  const groups = new Map();
  // the empty-state / "listing…" placeholder is a child of #hosts too — it has no
  // dataset.host, so it must never be mistaken for a host group
  for (const g of box.children) if (g.dataset.host) groups.set(g.dataset.host, g);
  const seen = new Set();
  hosts.forEach((h, i) => {
    seen.add(h.name);
    const g = groups.get(h.name);
    if (!g) { box.appendChild(hostEl(h, i)); return; }
    syncGroupHead(g, h, i);
    syncChips(g.querySelector('.chips'), h);
  });
  for (const [name, g] of groups) if (!seen.has(name)) g.remove();
  // "needs you" filter: hide non-needs-you chips (CSS) and their now-empty host groups
  box.classList.toggle('filtering', filterNeedsYou);
  const hidden = hiddenHostsSet();
  // the 👁 dims nothing when every host is shown, and goes amber with a count in
  // its tooltip when the list is filtered — a filter you forgot is a bug report
  const nh = hosts.filter((h) => hidden.has(h.name)).length;
  const hv = $('hostvis');
  if (hv) {
    hv.classList.toggle('filtered', nh > 0);
    hv.title = nh
      ? `${nh} of ${hosts.length} host${hosts.length > 1 ? 's' : ''} hidden from the views — click to show/hide them`
      : 'Choose which hosts the views show (same eye as the Space view Orbital Sessions manifest)';
  }
  for (const g of box.children) {
    if (!g.dataset.host) continue; // the empty-state placeholder is never filtered
    // the 👁 popup hides a host from the list; the 🔔 filter hides a host with
    // nothing awaiting you. Either reason is enough to drop the group.
    const hide = hidden.has(g.dataset.host)
      || (filterNeedsYou && !g.querySelector('.chip.needs-you'));
    g.style.display = hide ? 'none' : '';
  }
  renderHostsEmpty();
}

// An empty panel used to be silent: "no host in config.json", "the first poll is
// still running" and "the server is gone" all rendered as the same blank strip.
// (A host that is merely down keeps its group with an offline badge — not this.)
function renderHostsEmpty() {
  const box = $('hosts');
  const p = $('hosts-empty');
  let text = '', spin = false;
  if (hosts.length) text = allHostsHidden() ? 'all hosts are hidden — 👁 shows them again' : '';
  else if (firstLoad || scanServerPolling) { text = 'listing hosts and tmux sessions…'; spin = true; }
  else if (netFails) text = 'server unreachable — retrying…';
  else if (configError) text = `config.json unreadable (${configError}) — no host to list`;
  else text = 'no host in config.json — ⚙ opens it';
  if (!text) { if (p) p.remove(); return; }
  let el = p;
  if (!el) {
    el = document.createElement('div');
    el.id = 'hosts-empty';
    el.className = 'hosts-empty';
  }
  if (el.dataset.text !== text) { // rebuild only when the wording changes (spinner animates in CSS)
    el.dataset.text = text;
    const kids = [];
    if (spin) {
      const sp = document.createElement('span');
      sp.className = 'sp';
      sp.setAttribute('aria-hidden', 'true');
      kids.push(sp);
    }
    const tx = document.createElement('span');
    tx.textContent = text;
    kids.push(tx);
    el.textContent = ''; // (not replaceChildren: the vm DOM stub in test/ has no such method)
    el.append(...kids);
  }
  if (el.parentElement !== box) box.insertBefore(el, box.firstChild);
}

function syncGroupHead(g, h, idx) {
  const off = h.enabled === false;
  g.className = 'group tint-' + (idx % 5) + (off ? ' disabled' : h.error ? ' offline' : '');
  const [hst, nm, cnt] = g.querySelector('.group-head').children;
  hst.className = 'hst' + (off ? '' : h.state === 'slow' ? ' slow' : h.state === 'offline' ? ' offline' : '');
  hst.title = off ? 'disabled — click to enable' : h.state === 'offline' ? `unreachable: ${h.error}` : h.state === 'slow' ? 'connected, but slow' : 'connected';
  nm.title = off ? 'disabled — click to enable' : h.error ? `unreachable: ${h.error}` : `${h.sessions.length} session(s) — click to hide this host`;
  // the count is only useful when there is nothing to count (or the host is down) —
  // the chips already show the sessions; the total stays in the host-name tooltip
  const cntText = off ? 'off' : h.error ? 'offline' : h.sessions.length ? '' : '(0)';
  cnt.style.display = cntText ? '' : 'none';
  if (cnt.textContent !== cntText) cnt.textContent = cntText;
}

// click the host badge → flip "enabled" in config.json (optimistic, rolled back on error)
const pendingToggles = new Set(); // hosts with a toggle POST in flight
async function toggleHost(name) {
  const h = hosts.find((x) => x.name === name);
  if (!h) return;
  const wasEnabled = h.enabled !== false;
  h.enabled = !wasEnabled;
  pendingToggles.add(name);
  renderChips();
  populateHostSelect();
  try {
    const { ok, d, status } = await api('/api/hosts/toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: name }) });
    if (!ok) throw new Error(d.error || 'HTTP ' + status);
    // re-apply to whatever the current hosts array is (a poll may have swapped it)
    const cur = hosts.find((x) => x.name === name);
    if (cur) cur.enabled = d.enabled !== false; else h.enabled = d.enabled !== false;
  } catch (e) {
    const cur = hosts.find((x) => x.name === name);
    if (cur) cur.enabled = wasEnabled; else h.enabled = wasEnabled;
    setConnBanner(`⚠ could not ${wasEnabled ? 'hide' : 'show'} host “${name}”: ${e.message}`);
  } finally {
    pendingToggles.delete(name);
  }
  renderChips();
  populateHostSelect();
}

function syncChips(box, h) {
  const byKey = new Map();
  for (const c of box.children) byKey.set(c.dataset.key, c);
  const present = new Set();
  for (const s of h.sessions) {
    const key = keyOf(h.name, s.name);
    present.add(key); // O(1) removal check below (was h.sessions.some() per chip)
    const c = byKey.get(key);
    if (c) syncChip(c, { ...s, host: h.name }, h.state);
    else box.appendChild(chipEl({ ...s, host: h.name }, h.state));
  }
  for (const [key, c] of byKey) if (!present.has(key)) c.remove();
}

function syncChip(c, s, hostState) {
  const key = keyOf(s.host, s.name);
  c.classList.toggle('active', isKeyActive(key));
  c.classList.toggle('needs-you', needsYou.has(key));
  const ind = c.children[0];
  if (s.activity) { if (ind.className !== 'flash') { ind.className = 'flash'; ind.innerHTML = FLASH_SVG; } }
  else if (needsYou.has(key)) { if (ind.className !== 'need') { ind.className = 'need'; ind.innerHTML = ''; } }
  else { if (ind.className !== 'ind-empty') { ind.className = 'ind-empty'; ind.innerHTML = ''; } }
  const nm = c.children[1];
  const nmText = displayName(s);
  if (nm.textContent !== nmText) nm.textContent = nmText; // skip the DOM write when unchanged
  const others = otherAttached(s);
  // same guard as the textContent write above: the title only changes when the session
  // does, so a quiet poll must not rewrite the attribute on every chip
  const nmTitle = chipTitle(s, hostState, others);
  if (nm.title !== nmTitle) nm.title = nmTitle;
}

function hostEl(h, idx) {
  const g = document.createElement('div');
  g.dataset.host = h.name;
  g.className = 'group tint-' + (idx % 5);

  const head = document.createElement('div');
  head.className = 'group-head';
  const hst = document.createElement('span');
  hst.className = 'hst';
  const nm = document.createElement('span');
  nm.className = 'gname'; nm.textContent = h.name;
  const cnt = document.createElement('span');
  cnt.className = 'gcount';
  head.append(hst, nm, cnt);
  head.onclick = () => toggleHost(h.name);
  g.appendChild(head);
  syncGroupHead(g, h, idx); // titles/count/disabled state (single source: syncGroupHead)

  const chips = document.createElement('div');
  chips.className = 'chips';
  for (const s of h.sessions) chips.appendChild(chipEl({ ...s, host: h.name }, h.state));
  g.appendChild(chips);
  return g;
}

function chipEl(s, hostState) {
  const key = keyOf(s.host, s.name);
  const c = document.createElement('div');
  c.dataset.key = key;
  c.className = 'chip' + (isKeyActive(key) ? ' active' : '') + (needsYou.has(key) ? ' needs-you' : '');
  const others = otherAttached(s);
  // indicator: ⚡ while active, an amber dot when settled-but-awaiting-input ("needs
  // you"), nothing otherwise (host connection state is still on the host label)
  const ind = document.createElement('span');
  if (s.activity) {
    ind.className = 'flash';
    ind.innerHTML = FLASH_SVG;
  } else if (needsYou.has(key)) {
    ind.className = 'need';
  } else {
    ind.className = 'ind-empty';
  }
  const nm = document.createElement('span');
  nm.className = 'cname'; nm.textContent = displayName(s);
  nm.title = chipTitle(s, hostState, others);
  // actions: 👁 peek (scrollback, read-only) · ✎ rename · ✕ kill
  const pk = document.createElement('button');
  pk.className = 'cact';
  pk.textContent = '👁';
  pk.title = 'peek at the last lines (read-only — does not attach or resize the pane)';
  pk.onclick = (e) => { e.stopPropagation(); openPeek(key); };
  const rn = document.createElement('button');
  rn.className = 'cact';
  rn.textContent = '✎';
  rn.title = 'rename session';
  rn.onclick = (e) => { e.stopPropagation(); openRename(key); };
  const kl = document.createElement('button');
  kl.className = 'cact ckill';
  kl.textContent = '✕';
  kl.title = 'kill session (tmux kill-session)';
  kl.onclick = (e) => { e.stopPropagation(); openKill(key); };
  c.append(ind, nm, pk, rn, kl);
  c.onclick = () => {
    if (splitTerm && !splitActive) {
      attachSplit(key);
    } else {
      attach(key);
    }
  };
  return c;
}

// ---------- api polling ----------
let netFails = 0;
// first-load status: the page is blank until the first /api/sessions answers, and
// that first answer can take a while (cold SSH handshakes, dead hosts' ConnectTimeout).
// Say what's happening instead of showing an empty station with no explanation.
let firstLoad = true;
let firstLoadTimer = null;
function firstLoadStatus(text) {
  if (text) { setConnBanner(text); return; }
  firstLoad = false;
  if (firstLoadTimer) { clearTimeout(firstLoadTimer); firstLoadTimer = null; }
}
// poll cadence comes from the server (single source of truth); DEFAULT_POLL_MS is
// only the fallback for the first poll, before a response has supplied the real value
const DEFAULT_POLL_MS = 5000;
let pollMs = DEFAULT_POLL_MS;
let defaultCmd = 'pi'; // server's PI_CMD — placeholder for the +New command field
let cmdPresets = [];   // quick-command chips for the +New modal (from the server)
let refreshTimer = null;
let refreshing = false;
function setConnBanner(msg) {
  const el = $('conn');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.textContent = msg;
  el.style.display = 'block';
}
// ---------- listing status: what the poll is doing ----------
// Every poll re-lists every host's tmux sessions, and the panel just swaps under
// the cursor. When a poll is slow (dead host's SSH timeout, loaded box) or when the
// server's own first poll is still contacting hosts, say so next to the list.
// A fast local poll (tens of ms) must stay invisible: the label only appears once
// the request has been in flight for SCAN_BUSY_MS, so nothing strobes every 5 s.
const SCAN_BUSY_MS = 250;
let scanT0 = 0;                 // start of the in-flight /api/sessions request
let scanBusyTimer = null;       // delayed reveal (no flash for a 30 ms round-trip)
let scanTickTimer = null;       // 1 Hz: elapsed seconds on the label / auto-stop
let scanServerPolling = false;  // last answer was a placeholder (first poll running)
let configError = null;         // last reported config.json problem
let scanLabel = '';
function renderScan() {
  const el = $('scan');
  const ms = scanT0 ? Date.now() - scanT0 : 0;
  let label = '', wait = false, title = '';
  if (scanServerPolling) {
    wait = true;
    label = 'contacting hosts…';
    title = 'The server is still listing its first batch — hosts appear as they answer (a dead host costs its SSH timeout)';
  } else if (ms >= SCAN_BUSY_MS) {
    const s = Math.floor(ms / 1000);
    label = s >= 2 ? `listing… ${s}s` : 'listing…';
    title = `Listing hosts and tmux sessions — one /api/sessions request every ${Math.round(pollMs / 1000)} s`
      + (s >= 2 ? ' · slow to answer (a dead host costs its SSH timeout)' : '');
  }
  el.hidden = !label;
  el.classList.toggle('wait', !!label && wait);
  if (!label) { el.textContent = ''; el.title = ''; scanLabel = ''; return; }
  el.title = title;
  if (label !== scanLabel) { // the spinner is CSS; only the wording needs a rebuild
    scanLabel = label;
    const sp = document.createElement('span');
    sp.className = 'sp';
    sp.setAttribute('aria-hidden', 'true');
    const tx = document.createElement('span');
    tx.textContent = label;
    el.textContent = '';
    el.append(sp, tx);
  }
}
function scanTick() {
  if (!scanT0 && !scanServerPolling) { clearInterval(scanTickTimer); scanTickTimer = null; }
  renderScan();
}
function scanStart() {
  scanT0 = Date.now();
  if (scanBusyTimer) clearTimeout(scanBusyTimer);
  scanBusyTimer = setTimeout(renderScan, SCAN_BUSY_MS);
  if (!scanTickTimer) scanTickTimer = setInterval(scanTick, 1000);
}
function scanEnd() { // the request came back (or failed): stop counting
  scanT0 = 0;
  if (scanBusyTimer) { clearTimeout(scanBusyTimer); scanBusyTimer = null; }
  renderScan();
}
function fmtBytes(b) {
  if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
  return Math.round(b) + ' B';
}
function setNetReadout(n) {
  const el = $('net');
  el.textContent = `↓ ${fmtBytes(n.inBps)}/s · ↑ ${fmtBytes(n.outBps)}/s`;
  el.title = `server bandwidth (5 s average) — since start: ↓ ${fmtBytes(n.inTotal)} · ↑ ${fmtBytes(n.outTotal)}`;
  // Space view: TownView draws the console right of the Town Hall as canvas
  // art (same language as the Orbital Sessions manifest) — feed it the payload
  if (townView) townView.setNetData(n);
}
function clearNetReadout() {
  $('net').textContent = '';
  if (townView) townView.setNetData(null); // netDisplay: false → no console in Space view
}
async function refresh() {
  refreshTimer = null;
  if (refreshing) return; // one already in flight; it reschedules on completion
  refreshing = true;
  scanStart();
  if (firstLoad) {
    setConnBanner('Loading sessions…');
    if (!firstLoadTimer) firstLoadTimer = setTimeout(() => {
      if (firstLoad) setConnBanner('Still loading — contacting hosts (the first poll can take a few seconds)…');
    }, 3000);
  }
  try {
    const r = await fetch('/api/sessions');
    const d = await r.json();
    netFails = 0;
    configError = d.configError || null;
    if (Number.isFinite(d.pollMs) && d.pollMs > 0) pollMs = d.pollMs;
    if (typeof d.pi === 'string' && d.pi) defaultCmd = d.pi;
    // the preset list can change with config.json — re-render only when it differs
    if (Array.isArray(d.cmdPresets) && JSON.stringify(d.cmdPresets) !== JSON.stringify(cmdPresets)) {
      cmdPresets = d.cmdPresets;
      renderCmdPresets();
    }
    if (d.net) setNetReadout(d.net); else clearNetReadout(); // netDisplay: false
    // While a host's enable/disable toggle is in flight, a stale in-flight poll
    // must not snap it back to its old value (the "off → on → off" flicker).
    const prevHosts = hosts;
    hosts = (d.hosts || []).map((h) => {
      if (!pendingToggles.has(h.name)) return h;
      const local = prevHosts.find((x) => x.name === h.name);
      return local ? { ...h, enabled: local.enabled } : h;
    });
    updateNeedsYou();      // derive "needs you" from activity transitions (both views)
    renderNeedsYouBadge(); // keep the header badge current
    // currentConn(): the selected tab must keep its Town highlight across polls
    // (`active` is null in tab mode and would clear it every refresh)
    const conn = currentConn();
    if (townView && view === 'town') townView.update(hosts, conn && conn.key);
    if (view === 'list') renderChips();
    // keep the +New host select current in both views (the Town "+" button
    // relies on it being populated even when the list isn't shown)
    populateHostSelect();
    if (d.polling) {
      // the server's first (capped) poll is still running: keep the status banner AND
      // the header label — the data is a placeholder (possibly empty), the next poll
      // brings the real list
      scanServerPolling = true;
      setConnBanner('Still loading — contacting hosts (the first poll can take a few seconds)…');
    } else {
      scanServerPolling = false;
      firstLoadStatus(null);
      setConnBanner(d.configError ? `⚠ config.json unreadable (${d.configError}) — showing last good host list` : null);
    }
    renderScan();
    if (active) {
      const s = findSession(active.key);
      if (s) updateLocalBadge(s);
      // if !s: session died, ws close handles the UI
    }
    renderWinBar(); // windows move out-of-band too (a tmux keybinding, a script, C-b c)
  } catch {
    netFails++;
    if (firstLoad) {
      // no data at all yet — a failed first poll is not a "quick blip", say so now
      firstLoadStatus(null);
      setConnBanner('⚠ server unreachable — retrying…');
    } else {
      // one failed poll is normal (a server restart, a Wi-Fi blip) — stay silent so a
      // quick blip doesn't flash a scary banner over perfectly good data; two in a row
      // means the server is actually gone
      setConnBanner(netFails >= 2
        ? `⚠ server unreachable (${netFails} failed polls) — showing stale data`
        : null);
    }
  } finally {
    refreshing = false;
    scanEnd();
    renderHostsEmpty(); // first load / unreachable / no host configured
  }
  // the chips/badges are the only consumers of this poll in list view; in town
  // view the scene needs it too, so a hidden panel (Ctrl+B) doesn't stop it there.
  // With notifications on, a background tab KEEPS polling — an agent settling while
  // you are in another tab is exactly what the notification is for — but at a
  // gentler cadence so a forgotten tab is not a busy loop.
  const panelPaused = document.body.classList.contains('panel-hidden') && view !== 'town';
  const backgroundNotify = notifyEnabled && document.hidden;
  if (backgroundNotify || (!panelPaused && !document.hidden)) {
    refreshTimer = setTimeout(refresh, document.hidden ? Math.max(pollMs, NOTIFY_BG_POLL_MS) : pollMs);
  }
}
// hidden tabs stop polling (the browser only throttles them to ~1/s); one immediate
// refresh when the tab comes back. Exception: with notifications on the poll keeps
// running while hidden (see the scheduler in refresh()) — that is the whole point.
// A hidden tab must also not hold a terminal WS open: the server polls all hosts
// while any WS is alive and would stream the terminal to a tab nobody sees —
// detach on hide, reattach on show.
let hiddenAttachKey = null;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    // notifications want the background poll: restart it right away at the slow cadence
    if (notifyEnabled && !refreshing) refreshTimer = setTimeout(refresh, Math.max(pollMs, NOTIFY_BG_POLL_MS));
    if (active) { hiddenAttachKey = active.key; detach(); }
  } else {
    if (!refreshTimer && !refreshing && (view === 'town' || !document.body.classList.contains('panel-hidden'))) {
      refreshTimer = setTimeout(refresh, 0);
    }
    if (hiddenAttachKey) {
      const key = hiddenAttachKey; hiddenAttachKey = null;
      // stale data is safe to attach from: the host/name in the key are stable, and a
      // session killed while hidden just gets a clean "no such tmux session" close
      setTimeout(() => { if (!document.hidden && findSession(key)) attach(key); }, 0);
    }
  }
});
window.addEventListener('online', () => { if (townView) townView.needsRedraw = true; });
window.addEventListener('offline', () => { if (townView) townView.needsRedraw = true; });

// ---------- panel toggle ----------
const header = $('header');
const unhideBtn = $('unhide');
function setPanelHidden(hidden) {
  header.classList.toggle('hidden', hidden);
  unhideBtn.classList.toggle('hidden', !hidden);
  document.body.classList.toggle('panel-hidden', hidden);
  localStorage.setItem('pc.panel', hidden ? 'hidden' : 'shown');
  // pause/resume the 5 s GET poll: with the panel hidden nothing on screen uses it
  // (the terminal keeps working via its own WS; server-side polling follows that WS).
  // Exception: town view — the scene is fed by the poll, so Ctrl+B only hides the
  // header there and the poll keeps running.
  const pause = hidden && view !== 'town';
  if (pause) {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  } else if (!refreshTimer && !refreshing && !document.hidden) {
    refreshTimer = setTimeout(refresh, 0);
  }
  setTimeout(fitTerm, 50);
}
if (localStorage.getItem('pc.panel') === 'hidden') setPanelHidden(true);
$('toggle-panel').onclick = () => setPanelHidden(true);
unhideBtn.onclick = () => setPanelHidden(false);

// ---------- theme ----------
// town (default, no class) | classic (theme-classic) | light | contrast.
// Saved values from the old UI: '' (dark) and 'dark' both map to town.
function setTheme(name) {
  if (!name || name === 'dark') name = 'town';
  document.documentElement.classList.remove('theme-classic', 'theme-light', 'theme-contrast');
  if (name === 'classic' || name === 'light' || name === 'contrast')
    document.documentElement.classList.add('theme-' + name);
  localStorage.setItem('pc.theme', name);
  // keep the main terminal's palette in sync (xterm re-renders on a live theme
  // change); in the Town view the terminal window is always dark-scoped
  try {
    const inTown = document.body.classList.contains('view-town');
    term.options.theme = getTermTheme(inTown ? 'town' : name);
  } catch {}
}
function getTheme() {
  if (document.documentElement.classList.contains('theme-classic')) return 'classic';
  if (document.documentElement.classList.contains('theme-light')) return 'light';
  if (document.documentElement.classList.contains('theme-contrast')) return 'contrast';
  return 'town';
}
setTheme(localStorage.getItem('pc.theme') || 'town');

// ---------- view: Town (default) or List ----------
// Town renders herdr-world's town as the main page (public/town.js +
// /vendor/town-art.js): building per host, desk per session. List is the old
// chip list — the power-user view and the phone default.
let townView = null;
let view = 'list';
if (window.TownView) {
  townView = new TownView($('town'), {
    attach: (k) => attach(k),
    // town center (top building) opens the settings panel
    openSettings: () => { $('edit-config').click(); },
    // "+" at a building's reception: +New with that host preselected
    newSession: (host) => {
      populateHostSelect(); // ensure the drop-down is filled even in Town view
      const sel = $('ns-host');
      if ([...sel.options].some((o) => o.value === host)) sel.value = host;
      $('new-session').click();
    },
    // click host name: toggle polling on/off in config.json
    toggleHost: (host) => toggleHost(host),
    // click a desk's astronaut: propose renaming that session
    rename: (k) => openRename(k),
  });
  view = localStorage.getItem('pc.view') || (innerWidth < 640 ? 'list' : 'town');
}

// ---------- crew style (Space view) ----------
// minions (default) | evil (diabolic purple minions) | astronauts. Browser-only
// pref read by space-art.js's townCharacter; the sprite cache is keyed by mode,
// so the change applies live on the next frame.
function setCrew(mode) {
  if (mode !== 'minions' && mode !== 'evil' && mode !== 'astronauts') mode = 'minions';
  window.WhCrew = window.WhCrew || {};
  window.WhCrew.mode = mode;
  localStorage.setItem('pc.crew', mode);
  if (townView) townView.needsRedraw = true; // reduced-motion: force one redraw
}
setCrew(localStorage.getItem('pc.crew') || 'minions');
// The 🔔 needs-you badge changes parent with the view: in List view it is a
// header button beside the session chips, in Space view it joins the map-control
// column (bottom-left). Parked in the floating header's top-left corner it sat on
// top of the Orbital Sessions manifest — the drawn host/session list — and on
// narrower windows it covered the manifest's first rows (measured at 900x600:
// manifest starts at x=49, badge spans x=12..58).
function placeNeedsYou(inTown) {
  const el = $('needs-you');
  const host = inTown ? $('town-ctl') : $('header');
  if (!el || !host || el.parentElement === host) return;
  if (inTown) {
    host.insertBefore(el, host.firstElementChild); // first = top; bottom-anchored column ⇒ no jump
  } else {
    const sp = host.querySelector('.spacer');
    if (sp) host.insertBefore(el, sp); else host.appendChild(el);
  }
}
function setView(v) {
  if (v === 'town' && !townView) v = 'list'; // no art bundle → list only
  // The town floating window carries inline left/top/width/height from
  // move/resize — those are only valid in Town view. The List view's flex
  // layout must own the geometry (the terminal fills the space), so clear
  // them on the way out and remember them to restore on the way back.
  const tw = $('termwin');
  if (view === 'town' && v !== 'town') {
    townWinGeo = { left: tw.style.left, top: tw.style.top, width: tw.style.width, height: tw.style.height, right: tw.style.right, bottom: tw.style.bottom };
    tw.style.left = tw.style.top = tw.style.width = tw.style.height = tw.style.right = tw.style.bottom = '';
  } else if (view !== 'town' && v === 'town' && townWinGeo) {
    tw.style.left = townWinGeo.left; tw.style.top = townWinGeo.top;
    tw.style.width = townWinGeo.width; tw.style.height = townWinGeo.height;
    tw.style.right = townWinGeo.right; tw.style.bottom = townWinGeo.bottom;
  }
  view = v;
  localStorage.setItem('pc.view', v);
  document.body.classList.toggle('view-town', v === 'town');
  placeNeedsYou(v === 'town');
  // a session attached in List view keeps its floating window when Space view
  // takes over — attach() only adds the class when the town view is already up,
  // so without this the window would vanish on the switch (the CSS that shows
  // it is scoped to body.view-town, so the class is inert in List view)
  if (v === 'town' && active) $('termwin').classList.add('attached');
  $('view-toggle').textContent = v === 'town' ? 'List' : 'Space';
  if ($('town-view-toggle')) $('town-view-toggle').textContent = v === 'town' ? 'List' : 'Space';
  // the 👁 lives in the List header only: Space view already has the eye in its
  // ORBITAL SESSIONS manifest, and two switches for one state would just confuse
  $('hostvis').style.display = v === 'town' ? 'none' : '';
  if (townView) {
    if (v === 'town') { const conn = currentConn(); townView.update(hosts, conn && conn.key); townView.start(); }
    else { townView.stop(); renderChips(); populateHostSelect(); }
  } else if (v === 'list') {
    renderChips();
    populateHostSelect();
  }
  // surfaces over Town wear the Town skin: the terminal is always dark-scoped there
  try { term.options.theme = getTermTheme(v === 'town' ? 'town' : getTheme()); } catch {}
  syncTermButtons();
  setTimeout(fitTerm, 50);
}
$('view-toggle').onclick = () => setView(view === 'town' ? 'list' : 'town');
// "needs you" badge: in List view it toggles the filter; from Space view it turns the
// filter on and brings you to the list (the filter is a list-view display mode).
$('needs-you').onclick = () => {
  if (!needsYou.size) return;
  if (view === 'town') { filterNeedsYou = true; setView('list'); }
  else filterNeedsYou = !filterNeedsYou;
  renderChips();
  renderNeedsYouBadge();
};
setView(view);

// ---------- cwd completion: subdirectories on the chosen host (local or ssh) ----------
let dirsTimer = null;
let dirsReq = 0; // stale-response guard: only the latest fetch may render
const dirsBox = $('ns-dirs');
function hideDirs() { dirsBox.classList.remove('open'); dirsBox.innerHTML = ''; }
async function fetchDirs() {
  const host = $('ns-host').value;
  const p = $('ns-cwd').value.trim();
  if (!host) return hideDirs();
  const id = ++dirsReq;
  const dot = p.endsWith('.') ? '1' : '';
  const { ok, d } = await api('/api/dirs?host=' + encodeURIComponent(host) + '&path=' + encodeURIComponent(p) + '&dot=' + dot);
  if (id !== dirsReq) return; // a newer request superseded this one
  if (!ok || !Array.isArray(d.dirs)) { hideDirs(); return; }
  if (!d.dirs.length) { hideDirs(); return; }
  dirsBox.innerHTML = '';
  if (d.path) {
    const hint = document.createElement('div');
    hint.className = 'dim';
    hint.textContent = d.path;
    dirsBox.appendChild(hint);
  }
  for (const name of d.dirs) {
    const el = document.createElement('div');
    el.textContent = name + '/';
    el.title = (d.path ? d.path.replace(/\/$/, '') + '/' : '') + name;
    el.onclick = () => {
      let cur = $('ns-cwd').value.trim();
      // empty field means the host's home: build ~/name, not a bare relative name
      // (tmux would resolve that against the tmux server's own cwd)
      $('ns-cwd').value = cur ? (cur.endsWith('/') ? cur + name : cur + '/' + name) : '~/' + name;
      hideDirs();
      $('ns-cwd').focus();
      scheduleDirs(); // complete one level deeper
    };
    dirsBox.appendChild(el);
  }
  dirsBox.classList.add('open');
}
function scheduleDirs() {
  clearTimeout(dirsTimer);
  dirsTimer = setTimeout(fetchDirs, 250);
}
$('ns-cwd').addEventListener('input', scheduleDirs);
$('ns-cwd').addEventListener('focus', fetchDirs);
$('ns-cwd').addEventListener('blur', () => setTimeout(hideDirs, 150)); // let the suggestion click land first
$('ns-host').addEventListener('change', scheduleDirs);

// ---------- quick-command presets (+New modal icon chips) ----------
// Icons are a closed map: a preset's `icon` either names one of these or is
// rendered literally (an emoji from config.json), so config text can never
// inject markup here. The brand glyphs are the real logos (fetched from the
// web, 2026-11-30): pi — earendil-works/pi favicon (pixel π), bolt —
// opensec-git/Pi-Bolt logo.svg, gemini/bash/claude/opencode/copilot — Simple
// Icons (googlegemini #8E75B2, gnubash #4EAA25, anthropic in Claude terracotta
// #D97757 — the simple-icons hex #191919 is the Anthropic company mark,
// invisible on the dark chip), aider — Aider-AI/aider website brain.svg
// (#12B886), codex — OpenAI 2025 symbol (openai.com/brand, via Wikimedia
// Commons). The monochrome marks (opencode, copilot, codex) use currentColor
// so they survive the light theme; the colored ones keep their brand fills.
// The chip label/border still follow the theme.
const CMD_ICONS = {
  pi: '<svg viewBox="0 0 4 4" shape-rendering="crispEdges" aria-hidden="true"><rect x="0" y="0" width="3" height="1" fill="#E48A7A"/><rect x="2" y="1" width="1" height="1" fill="#E48A7A"/><rect x="0" y="1" width="1" height="3" fill="#4F8EB3"/><rect x="1" y="2" width="1" height="1" fill="#4F8EB3"/><rect x="3" y="2" width="1" height="2" fill="#EAB65D"/></svg>',
  bolt: '<svg viewBox="0 0 800 800" aria-hidden="true"><polygon fill="#F7C04A" points="540,100 220,460 390,460"/><polygon fill="#E9A42C" points="540,100 390,460 430,320"/><polygon fill="#4C96EA" points="430,320 390,460 300,700"/><polygon fill="#2A78D6" points="430,320 300,700 600,320"/></svg>',
  gemini: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#8E75B2" d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81"/></svg>',
  bash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4EAA25" d="M21.038,4.9l-7.577-4.498C13.009,0.134,12.505,0,12,0c-0.505,0-1.009,0.134-1.462,0.403L2.961,4.9 C2.057,5.437,1.5,6.429,1.5,7.503v8.995c0,1.073,0.557,2.066,1.462,2.603l7.577,4.497C10.991,23.866,11.495,24,12,24 c0.505,0,1.009-0.134,1.461-0.402l7.577-4.497c0.904-0.537,1.462-1.529,1.462-2.603V7.503C22.5,6.429,21.943,5.437,21.038,4.9z M15.17,18.946l0.013,0.646c0.001,0.078-0.05,0.167-0.111,0.198l-0.383,0.22c-0.061,0.031-0.111-0.007-0.112-0.085L14.57,19.29 c-0.328,0.136-0.66,0.169-0.872,0.084c-0.04-0.016-0.057-0.075-0.041-0.142l0.139-0.584c0.011-0.046,0.036-0.092,0.069-0.121 c0.012-0.011,0.024-0.02,0.036-0.026c0.022-0.011,0.043-0.014,0.062-0.006c0.229,0.077,0.521,0.041,0.802-0.101 c0.357-0.181,0.596-0.545,0.592-0.907c-0.003-0.328-0.181-0.465-0.613-0.468c-0.55,0.001-1.064-0.107-1.072-0.917 c-0.007-0.667,0.34-1.361,0.889-1.8l-0.007-0.652c-0.001-0.08,0.048-0.168,0.111-0.2l0.37-0.236 c0.061-0.031,0.111,0.007,0.112,0.087l0.006,0.653c0.273-0.109,0.511-0.138,0.726-0.088c0.047,0.012,0.067,0.076,0.048,0.151 l-0.144,0.578c-0.011,0.044-0.036,0.088-0.065,0.116c-0.012,0.012-0.025,0.021-0.038,0.028c-0.019,0.01-0.038,0.013-0.057,0.009 c-0.098-0.022-0.332-0.073-0.699,0.113c-0.385,0.195-0.52,0.53-0.517,0.778c0.003,0.297,0.155,0.387,0.681,0.396 c0.7,0.012,1.003,0.318,1.01,1.023C16.105,17.747,15.736,18.491,15.17,18.946z M19.143,17.859c0,0.06-0.008,0.116-0.058,0.145 l-1.916,1.164c-0.05,0.029-0.09,0.004-0.09-0.056v-0.494c0-0.06,0.037-0.093,0.087-0.122l1.887-1.129 c0.05-0.029,0.09-0.004,0.09,0.056V17.859z M20.459,6.797l-7.168,4.427c-0.894,0.523-1.553,1.109-1.553,2.187v8.833 c0,0.645,0.26,1.063,0.66,1.184c-0.131,0.023-0.264,0.039-0.398,0.039c-0.42,0-0.833-0.114-1.197-0.33L3.226,18.64 c-0.741-0.44-1.201-1.261-1.201-2.142V7.503c0-0.881,0.46-1.702,1.201-2.142l7.577-4.498c0.363-0.216,0.777-0.33,1.197-0.33 c0.419,0,0.833,0.114,1.197,0.33l7.577,4.498c0.624,0.371,1.046,1.013,1.164,1.732C21.686,6.557,21.12,6.411,20.459,6.797z"/></svg>',
  claude: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#D97757" d="M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z"/></svg>',
  opencode: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M22 24H2V0h20zM17 4.8H7v14.4h10z"/></svg>',
  aider: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#12B886" d="M21.33,12.91C21.42,14.46 20.71,15.95 19.44,16.86L20.21,18.35C20.44,18.8 20.47,19.33 20.27,19.8C20.08,20.27 19.69,20.64 19.21,20.8L18.42,21.05C18.25,21.11 18.06,21.14 17.88,21.14C17.37,21.14 16.89,20.91 16.56,20.5L14.44,18C13.55,17.85 12.71,17.47 12,16.9C11.5,17.05 11,17.13 10.5,17.13C9.62,17.13 8.74,16.86 8,16.34C7.47,16.5 6.93,16.57 6.38,16.56C5.59,16.57 4.81,16.41 4.08,16.11C2.65,15.47 1.7,14.07 1.65,12.5C1.57,11.78 1.69,11.05 2,10.39C1.71,9.64 1.68,8.82 1.93,8.06C2.3,7.11 3,6.32 3.87,5.82C4.45,4.13 6.08,3 7.87,3.12C9.47,1.62 11.92,1.46 13.7,2.75C14.12,2.64 14.56,2.58 15,2.58C16.36,2.55 17.65,3.15 18.5,4.22C20.54,4.75 22,6.57 22.08,8.69C22.13,9.8 21.83,10.89 21.22,11.82C21.29,12.18 21.33,12.54 21.33,12.91M16.33,11.5C16.9,11.57 17.35,12 17.35,12.57A1,1 0 0,1 16.35,13.57H15.72C15.4,14.47 14.84,15.26 14.1,15.86C14.35,15.95 14.61,16 14.87,16.07C20,16 19.4,12.87 19.4,12.82C19.34,11.39 18.14,10.27 16.71,10.33A1,1 0 0,1 15.71,9.33A1,1 0 0,1 16.71,8.33C17.94,8.36 19.12,8.82 20.04,9.63C20.09,9.34 20.12,9.04 20.12,8.74C20.06,7.5 19.5,6.42 17.25,6.21C16,3.25 12.85,4.89 12.85,5.81V5.81C12.82,6.04 13.06,6.53 13.1,6.56A1,1 0 0,1 14.1,7.56C14.1,8.11 13.65,8.56 13.1,8.56V8.56C12.57,8.54 12.07,8.34 11.67,8C11.19,8.31 10.64,8.5 10.07,8.56V8.56C9.5,8.61 9.03,8.21 9,7.66C8.92,7.1 9.33,6.61 9.88,6.56C10.04,6.54 10.82,6.42 10.82,5.79V5.79C10.82,5.13 11.07,4.5 11.5,4C10.58,3.75 9.59,4.08 8.59,5.29C6.75,5 6,5.25 5.45,7.2C4.5,7.67 4,8 3.78,9C4.86,8.78 5.97,8.87 7,9.25C7.5,9.44 7.78,10 7.59,10.54C7.4,11.06 6.82,11.32 6.3,11.13C5.57,10.81 4.75,10.79 4,11.07C3.68,11.34 3.68,11.9 3.68,12.34C3.68,13.08 4.05,13.77 4.68,14.17C5.21,14.44 5.8,14.58 6.39,14.57C6.24,14.31 6.11,14.04 6,13.76C5.81,13.22 6.1,12.63 6.64,12.44C7.18,12.25 7.77,12.54 7.96,13.08C8.36,14.22 9.38,15 10.58,15.13C11.95,15.06 13.17,14.25 13.77,13C14,11.62 15.11,11.5 16.33,11.5M18.33,18.97L17.71,17.67L17,17.83L18,19.08L18.33,18.97M13.68,10.36C13.7,9.83 13.3,9.38 12.77,9.33C12.06,9.29 11.37,9.53 10.84,10C10.27,10.58 9.97,11.38 10,12.19A1,1 0 0,0 11,13.19C11.57,13.19 12,12.74 12,12.19C12,11.92 12.07,11.65 12.23,11.43C12.35,11.33 12.5,11.28 12.66,11.28C13.21,11.31 13.68,10.9 13.68,10.36Z"/></svg>',
  copilot: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M23.922 16.997C23.061 18.492 18.063 22.02 12 22.02 5.937 22.02.939 18.492.078 16.997A.641.641 0 0 1 0 16.741v-2.869a.883.883 0 0 1 .053-.22c.372-.935 1.347-2.292 2.605-2.656.167-.429.414-1.055.644-1.517a10.098 10.098 0 0 1-.052-1.086c0-1.331.282-2.499 1.132-3.368.397-.406.89-.717 1.474-.952C7.255 2.937 9.248 1.98 11.978 1.98c2.731 0 4.767.957 6.166 2.093.584.235 1.077.546 1.474.952.85.869 1.132 2.037 1.132 3.368 0 .368-.014.733-.052 1.086.23.462.477 1.088.644 1.517 1.258.364 2.233 1.721 2.605 2.656a.841.841 0 0 1 .053.22v2.869a.641.641 0 0 1-.078.256Zm-11.75-5.992h-.344a4.359 4.359 0 0 1-.355.508c-.77.947-1.918 1.492-3.508 1.492-1.725 0-2.989-.359-3.782-1.259a2.137 2.137 0 0 1-.085-.104L4 11.746v6.585c1.435.779 4.514 2.179 8 2.179 3.486 0 6.565-1.4 8-2.179v-6.585l-.098-.104s-.033.045-.085.104c-.793.9-2.057 1.259-3.782 1.259-1.59 0-2.738-.545-3.508-1.492a4.359 4.359 0 0 1-.355-.508Zm2.328 3.25c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm-5 0c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm3.313-6.185c.136 1.057.403 1.913.878 2.497.442.544 1.134.938 2.344.938 1.573 0 2.292-.337 2.657-.751.384-.435.558-1.15.558-2.361 0-1.14-.243-1.847-.705-2.319-.477-.488-1.319-.862-2.824-1.025-1.487-.161-2.192.138-2.533.529-.269.307-.437.808-.438 1.578v.021c0 .265.021.562.063.893Zm-1.626 0c.042-.331.063-.628.063-.894v-.02c-.001-.77-.169-1.271-.438-1.578-.341-.391-1.046-.69-2.533-.529-1.505.163-2.347.537-2.824 1.025-.462.472-.705 1.179-.705 2.319 0 1.211.175 1.926.558 2.361.365.414 1.084.751 2.657.751 1.21 0 1.902-.394 2.344-.938.475-.584.742-1.44.878-2.497Z"/></svg>',
  codex: '<svg viewBox="1.68 1.75 16.65 16.5" aria-hidden="true"><path fill="currentColor" d="M11.248 18.25q-.825 0-1.568-.314a4.3 4.3 0 0 1-1.32-.874 4 4 0 0 1-1.304.214 4 4 0 0 1-2.046-.544 4.27 4.27 0 0 1-1.518-1.485 4 4 0 0 1-.56-2.095q0-.48.131-1.04A4.4 4.4 0 0 1 2.04 10.71a4.07 4.07 0 0 1 .017-3.4 4.2 4.2 0 0 1 1.056-1.418 3.8 3.8 0 0 1 1.6-.842 3.9 3.9 0 0 1 .76-1.683q.593-.759 1.451-1.188a4.04 4.04 0 0 1 1.832-.429q.825 0 1.567.313.742.314 1.32.875a4 4 0 0 1 1.304-.215q1.106 0 2.046.545a4.14 4.14 0 0 1 1.501 1.485q.578.941.578 2.095 0 .48-.132 1.04.66.61 1.023 1.419.363.792.363 1.666 0 .892-.38 1.717a4.3 4.3 0 0 1-1.072 1.435 3.8 3.8 0 0 1-1.584.825 3.8 3.8 0 0 1-.775 1.683 4.06 4.06 0 0 1-1.436 1.188 4.04 4.04 0 0 1-1.832.429m-4.076-2.062q.825 0 1.435-.347l3.103-1.782a.36.36 0 0 0 .164-.313v-1.42L7.881 14.62a.67.67 0 0 1-.726 0l-3.118-1.798a.5.5 0 0 1-.017.115v.198q0 .841.396 1.551.413.693 1.139 1.089a3.2 3.2 0 0 0 1.617.412m.165-2.69a.4.4 0 0 0 .181.05q.083 0 .165-.05l1.238-.71-3.977-2.31a.7.7 0 0 1-.363-.643v-3.58q-.825.362-1.32 1.122a2.9 2.9 0 0 0-.495 1.65q0 .809.413 1.55.412.743 1.072 1.123zm3.91 3.663q.875 0 1.585-.396a2.96 2.96 0 0 0 1.534-2.64v-3.564a.32.32 0 0 0-.165-.297l-1.254-.726v4.604a.7.7 0 0 1-.363.643l-3.119 1.799a3 3 0 0 0 1.783.577m.627-6.039V8.878L10.01 7.822 8.129 8.878v2.244l1.881 1.056zM7.057 5.859a.7.7 0 0 1 .363-.644l3.119-1.798a3 3 0 0 0-1.782-.578q-.874 0-1.584.396A2.96 2.96 0 0 0 6.05 4.324a3.07 3.07 0 0 0-.396 1.551v3.547q0 .199.165.314l1.237.726zm8.383 7.887q.825-.364 1.303-1.123.495-.758.495-1.65a3.15 3.15 0 0 0-.412-1.55q-.413-.743-1.073-1.123l-3.086-1.782q-.099-.065-.181-.049a.3.3 0 0 0-.165.05l-1.238.692 3.993 2.327a.6.6 0 0 1 .264.264.64.64 0 0 1 .1.363zm-3.317-8.382a.63.63 0 0 1 .726 0l3.135 1.831v-.297q0-.792-.396-1.501a2.86 2.86 0 0 0-1.105-1.155q-.71-.43-1.65-.43-.825 0-1.436.347L8.294 5.941a.36.36 0 0 0-.165.314v1.418z"/></svg>',
  robot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3.8" y="8" width="16.4" height="11.4" rx="3.2"/><path d="M12 8V4.6" stroke-linecap="round"/><circle cx="12" cy="3.3" r="1.3" fill="currentColor" stroke="none"/><circle cx="9.1" cy="13.3" r="1.35" fill="currentColor" stroke="none"/><circle cx="14.9" cy="13.3" r="1.35" fill="currentColor" stroke="none"/></svg>',
  term: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6.8l4.7 5.2-4.7 5.2"/><path d="M12.4 17.4h7.1"/></svg>',
};
function renderCmdPresets() {
  const box = $('ns-presets');
  if (!box) return;
  box.innerHTML = '';
  const def = hostDefaultCmd($('ns-host').value);
  for (const p of cmdPresets) {
    if (!p || typeof p.cmd !== 'string' || !p.cmd.trim()) continue;
    const cmd = p.cmd.trim();
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cmdpreset';
    b.dataset.cmd = cmd;
    if (CMD_ICONS[p.icon]) {
      b.innerHTML = CMD_ICONS[p.icon]; // static markup from our own map only
    } else if (p.icon) {
      const s = document.createElement('span');
      s.className = 'cp-emoji';
      s.textContent = p.icon; // literal emoji/glyph from config
      b.appendChild(s);
    }
    const t = document.createElement('span');
    t.textContent = p.label || cmd;
    b.appendChild(t);
    b.title = cmd === def ? `${cmd} — this host's default` : cmd;
    b.onclick = () => {
      const inp = $('ns-cmd');
      // tap again to go back to "blank = host default"
      inp.value = inp.value.trim() === cmd ? '' : cmd;
      syncCmdPresets();
      inp.focus();
    };
    box.appendChild(b);
  }
  box.style.display = box.children.length ? '' : 'none';
  syncCmdPresets();
}
// highlight the chip matching the command field, and mark the host's default one
function syncCmdPresets() {
  const box = $('ns-presets');
  if (!box) return;
  const cur = $('ns-cmd').value.trim();
  const def = hostDefaultCmd($('ns-host').value);
  for (const b of box.children) {
    b.classList.toggle('on', !!cur && b.dataset.cmd === cur);
    b.classList.toggle('def', b.dataset.cmd === def);
  }
}
$('ns-cmd').addEventListener('input', syncCmdPresets);

// ---------- new session modal ----------
const modal = $('modal-bg');
function populateHostSelect() {
  // skip the DOM rebuild when the host list (names + reachability + enabled) is unchanged
  const snap = hosts.map((h) => h.name + (h.error ? '!' : '') + (h.enabled === false ? 'x' : '')).join(',');
  if (snap === lastHostsSnap) return;
  lastHostsSnap = snap;
  const sel = $('ns-host');
  const cur = sel.value;
  sel.innerHTML = '';
  for (const h of hosts) {
    if (h.enabled === false) continue; // hidden hosts can't receive new sessions
    const o = document.createElement('option');
    o.value = h.name;
    o.textContent = h.name + (h.error ? ' (offline)' : '');
    o.disabled = !!h.error;
    sel.appendChild(o);
  }
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
}
function hostDefaultCmd(name) {
  // placeholder for the +New command field: the selected host's per-host cmd
  // (config "cmd"), falling back to the server's global PI_CMD
  const h = hosts.find((x) => x.name === name);
  const c = h && typeof h.cmd === 'string' && h.cmd.trim() ? h.cmd.trim() : defaultCmd;
  return c;
}
$('new-session').onclick = () => { $('ns-err').textContent = ''; $('ns-name').value = ''; $('ns-cwd').value = ''; $('ns-cmd').value = ''; $('ns-cmd').placeholder = hostDefaultCmd($('ns-host').value); $('ns-ok').disabled = false; hideDirs(); renderCmdPresets(); openModal(modal); $('ns-name').focus(); };
$('ns-host').addEventListener('change', () => { $('ns-cmd').placeholder = hostDefaultCmd($('ns-host').value); renderCmdPresets(); });
wireModal(modal, { cancel: $('ns-cancel'), ok: $('ns-ok'), doOk: doNewSession, onClose: closeNewModal });
async function doNewSession() {
  const host = $('ns-host').value;
  const name = $('ns-name').value.trim();
  const cwd = $('ns-cwd').value.trim() || undefined;
  const cmd = $('ns-cmd').value.trim() || undefined;
  if (!host) { $('ns-err').textContent = 'no reachable host'; return; }
  if (!name) { $('ns-err').textContent = 'name: required (start with letter/digit, then letters, digits, . _ -)'; return; }
  if (!NAME_RE.test(name)) { $('ns-err').textContent = NAME_ERR; return; }
  const ok = $('ns-ok');
  ok.disabled = true; // guard against double-submit while the POST is in flight
  $('ns-err').textContent = 'creating…';
  let r, d;
  try {
    r = await fetch('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host, name, cwd, cmd }) });
    d = await r.json();
  } catch (e) {
    ok.disabled = false;
    $('ns-err').textContent = 'network error';
    return;
  }
  if (!r.ok) { ok.disabled = false; showErr($('ns-err'), d); return; }
  // Keep the modal open ("starting…") and attach HIDDEN: the terminal window is
  // revealed only once the command produces visible output (or after a timeout),
  // so the user never sees an empty window while a slow command (pi-bolt) boots.
  $('ns-err').textContent = 'starting…';
  await refresh();
  // pass host+name explicitly: the list refresh above may still be stale (the
  // server's background re-poll lags the POST), so attach must not rely on findSession
  attach(keyOf(host, name), { hidden: true, host, name });
  // ok stays disabled — the modal is closed on reveal (or the user cancels, which
  // reveals). It's re-enabled the next time the +New modal is opened.
}

// ---------- config editor (friendly form) ----------
const cfgBg = $('cfg-bg');
const REDACTED = '__REDACTED__'; // mirrors server: token/totp are never returned in the clear
let cfgBase = null;      // full config snapshot from GET — the save base, so no field is ever dropped
let cfgCsrf = null;      // one-use CSRF token from GET /api/config — required to save (PUT)
let cfgHostDraft = [];   // working copy of the host list for this modal open
let cfgTokenUnchanged = true;

// --- hosts ---
function renderHostRow(host, idx) {
  const row = document.createElement('div');
  row.className = 'cfg-host';
  row.innerHTML =
    '<div class="cfg-host-top"><span class="cfg-host-name"></span>' +
    '<div class="cfg-host-actions">' +
    '<button type="button" class="cfg-up" data-act="up" title="Move up">↑</button>' +
    '<button type="button" class="cfg-down" data-act="down" title="Move down">↓</button>' +
    '<button type="button" class="cfg-host-remove" data-act="remove" title="Remove">✕</button>' +
    '</div></div>' +
    '<div class="cfg-host-row">' +
    '<input class="cfg-h-name" type="text" placeholder="name">' +
    '<input class="cfg-h-ssh" type="text" placeholder="ssh (user@host[:port])">' +
    '<input class="cfg-h-cmd" type="text" placeholder="cmd (default: pi)">' +
    '<label class="cfg-h-enchk"><span>on</span><input class="cfg-h-enabled" type="checkbox"></label>' +
    '</div>';
  const name = row.querySelector('.cfg-h-name');
  const ssh = row.querySelector('.cfg-h-ssh');
  const cmd = row.querySelector('.cfg-h-cmd');
  const en = row.querySelector('.cfg-h-enabled');
  const label = row.querySelector('.cfg-host-name');
  const sync = () => { cfgHostDraft[idx].name = name.value; label.textContent = name.value || 'unnamed'; };
  name.addEventListener('input', sync);
  ssh.addEventListener('input', () => { cfgHostDraft[idx].ssh = ssh.value; });
  cmd.addEventListener('input', () => { cfgHostDraft[idx].cmd = cmd.value; });
  en.addEventListener('change', () => { cfgHostDraft[idx].enabled = en.checked ? undefined : false; });
  label.textContent = host.name || 'unnamed';
  name.value = host.name || '';
  ssh.value = host.ssh || '';
  cmd.value = host.cmd || '';
  en.checked = host.enabled !== false;
  row.querySelector('[data-act=up]').onclick = () => moveHost(idx, idx - 1);
  row.querySelector('[data-act=down]').onclick = () => moveHost(idx, idx + 1);
  row.querySelector('[data-act=remove]').onclick = () => removeHost(idx);
  return row;
}
function renderHosts() {
  const wrap = $('cfg-hosts');
  wrap.innerHTML = '';
  cfgHostDraft.forEach((h, i) => wrap.appendChild(renderHostRow(h, i)));
}
function moveHost(from, to) {
  if (to < 0 || to >= cfgHostDraft.length) return;
  const m = cfgHostDraft.splice(from, 1)[0];
  cfgHostDraft.splice(to, 0, m);
  renderHosts();
}
function removeHost(idx) { cfgHostDraft.splice(idx, 1); renderHosts(); }
function normalizeHost(h) {
  const name = (h.name || '').trim();
  const out = { name };
  const ssh = (h.ssh || '').trim();
  const cmd = (h.cmd || '').trim();
  if (ssh) out.ssh = ssh;
  if (cmd) out.cmd = cmd;
  if (h.enabled === false) out.enabled = false;
  return out;
}

// --- tls paths reveal ---
function toggleTlsPaths() { $('cfg-tls-paths').style.display = $('cfg-tls').checked ? '' : 'none'; }

// --- fill the form from a config object (GET shape) ---
function fillForm(cfg) {
  cfgBase = JSON.parse(JSON.stringify(cfg));
  $('cfg-port').value = cfg.port != null ? cfg.port : '';
  $('cfg-host').value = cfg.host || '';
  $('cfg-pollMs').value = cfg.pollMs != null ? cfg.pollMs : '';
  $('cfg-netDisplay').checked = !!cfg.netDisplay;
  $('cfg-theme').value = getTheme();
  $('cfg-crew').value = (window.WhCrew && window.WhCrew.mode) || 'astronauts';
  $('cfg-tabs').checked = tabsEnabled;
  $('cfg-notify').checked = notifyEnabled; // browser pref: the file has no opinion
  $('cfg-tls').checked = !!cfg.tls;
  toggleTlsPaths();
  $('cfg-cert').value = cfg.cert || '';
  $('cfg-key').value = cfg.key || '';
  $('cfg-twoFA').value = cfg.twoFA || '';
  // the server always redacts the token → keep it masked; reveal only works after typing a new value
  cfgTokenUnchanged = (cfg.token === REDACTED);
  $('cfg-token').value = '';
  cfgHostDraft = (Array.isArray(cfg.hosts) ? cfg.hosts : []).map((h) => ({ ...h }));
  renderHosts();
  populateBindSuggestions();
}

// offer 0.0.0.0 + the server's real addresses as bind-address suggestions (datalist).
// fetched from the server because the browser can't read its network interfaces.
async function populateBindSuggestions() {
  const dl = $('cfg-host-list');
  if (!dl) return;
  dl.innerHTML = '';
  let addresses = [];
  try {
    const r = await api('/api/net-interfaces');
    if (r.ok && Array.isArray(r.d.addresses)) addresses = r.d.addresses;
  } catch {}
  const current = $('cfg-host').value.trim();
  const seen = new Set();
  const add = (v) => {
    if (v && !seen.has(v)) {
      seen.add(v);
      const o = document.createElement('option');
      o.value = v;
      dl.appendChild(o);
    }
  };
  add('0.0.0.0');       // propose "bind to all" first
  addresses.forEach(add);
  add(current);        // keep a custom value that isn't in the list selectable
}

// --- build the FULL config payload: start from the snapshot, override only edited fields ---
function buildPayload() {
  const p = JSON.parse(JSON.stringify(cfgBase));
  const pv = $('cfg-port').value.trim();
  p.port = pv === '' ? cfgBase.port : Number(pv);
  p.host = $('cfg-host').value.trim();
  const pmv = $('cfg-pollMs').value.trim();
  p.pollMs = pmv === '' ? cfgBase.pollMs : Number(pmv);
  p.netDisplay = $('cfg-netDisplay').checked;
  p.tls = $('cfg-tls').checked;
  p.cert = $('cfg-cert').value.trim();
  p.key = $('cfg-key').value.trim();
  p.twoFA = $('cfg-twoFA').value || undefined;
  p.hosts = cfgHostDraft.map(normalizeHost);
  // CSRF: the one-use synchronizer token from GET /api/config — required for the
  // server to accept the write (protects token/2FA/totp/tls/hosts against CSRF).
  p.csrf = cfgCsrf;
  // 2FA off → drop any enrolled secret so login stops asking for a code and the
  // settings panel later shows "not enrolled"; otherwise never touch the secret.
  if ($('cfg-twoFA').value === '') {
    delete p.totp;
  } else {
    // the form never edits the TOTP secret value → preserve whatever is in config.json
    p.totp = REDACTED;
  }
  // token: preserve unless the user typed a new value
  p.token = cfgTokenUnchanged ? REDACTED : $('cfg-token').value;
  // drop empty path fields the server would not want
  if (p.cert === '') delete p.cert;
  if (p.key === '') delete p.key;
  if (p.host === '') delete p.host;
  return p;
}

$('edit-config').onclick = async () => {
  $('cfg-err').textContent = '';
  cfgBg.classList.add('open');
  tfRefresh();
  // fetch version for display
  try {
    const vr = await api('/api/version');
    if (vr.ok) {
      $('cfg-title').textContent = 'config.json — tmux-webhub v' + vr.d.version;
    }
  } catch {}
  const { ok, d } = await api('/api/config');
  if (!ok) { $('cfg-err').textContent = d.error || 'failed to load config'; return; }
  cfgCsrf = d.csrf || null; // required by the PUT — a fresh one per modal open
  fillForm(JSON.parse(d.raw));
};
$('cfg-cancel').onclick = () => cfgBg.classList.remove('open');
$('cfg-logout').onclick = async () => {
  await fetch('/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  location.replace('/');
};
cfgBg.addEventListener('click', (e) => { if (e.target === cfgBg) cfgBg.classList.remove('open'); });
$('cfg-save').onclick = async () => {
  const p = buildPayload();
  if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) { $('cfg-err').textContent = 'enter a valid port (1–65535)'; return; }
  if (!Number.isInteger(p.pollMs) || p.pollMs < 250) { $('cfg-err').textContent = 'poll interval must be ≥250 ms'; return; }
  if (!p.host) { $('cfg-err').textContent = 'enter a bind address'; return; }
  if (p.hosts.some((h) => !h.name)) { $('cfg-err').textContent = 'every host needs a name'; return; }
  if (!cfgTokenUnchanged && !$('cfg-token').value.trim()) {
    if (!confirm('Clear the access token? This puts the server in open (no-token) mode.')) return;
  }
  $('cfg-save').disabled = true;
  const { ok, d } = await api('/api/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
  $('cfg-save').disabled = false;
  if (!ok) { $('cfg-err').textContent = d.error || 'failed to save'; return; }
  cfgBg.classList.remove('open');
  await refresh(); // mtime changed → server reloads hosts, cache invalidated
};
// one-time form bindings
$('cfg-tls').addEventListener('change', toggleTlsPaths);
$('cfg-theme').addEventListener('change', () => setTheme($('cfg-theme').value));
// Crew style: browser-only pref — applies immediately, no server round-trip.
$('cfg-crew').addEventListener('change', () => setCrew($('cfg-crew').value));
// Session tabs: browser-only pref — applies immediately, no server round-trip.
$('cfg-tabs').addEventListener('change', () => setTabsEnabled($('cfg-tabs').checked));
// Notifications: browser-only pref + a permission prompt (this change event is the
// user gesture the prompt needs).
$('cfg-notify').addEventListener('change', () => setNotify($('cfg-notify').checked));
$('cfg-token-toggle').onclick = () => {
  const inp = $('cfg-token');
  const showing = inp.type === 'text';
  inp.type = showing ? 'password' : 'text';
  $('cfg-token-toggle').textContent = showing ? 'show' : 'hide';
};
$('cfg-token').addEventListener('input', () => { cfgTokenUnchanged = false; });
$('cfg-host-add').onclick = () => { cfgHostDraft.push({ name: '' }); renderHosts(); };
// tab navigation between Server / Authentication / Hosts
function switchCfgTab(name) {
  document.querySelectorAll('.cfg-tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll('.cfg-sec[data-section]').forEach((s) => { s.style.display = s.dataset.section === name ? '' : 'none'; });
}
document.querySelectorAll('.cfg-tab').forEach((b) => { b.onclick = () => switchCfgTab(b.dataset.tab); });

// ---------- 2FA panel ----------
async function tfRefresh() {
  let s;
  try { s = await (await fetch('/api/totp/status')).json(); } catch { s = { mode: null, enrolled: false }; }
  $('tf-state').textContent = s.mode
    ? (s.mode + (s.enrolled ? ' — enrolled' : ' — not enrolled'))
    : 'off (set "twoFA" in config.json, restart)';
  $('tf-enrolled').style.display = s.enrolled ? 'flex' : 'none';
  $('tf-not-enrolled').style.display = s.enrolled ? 'none' : '';
}
$('tf-disable').onclick = async () => {
  $('tf-err').textContent = '';
  const code = $('tf-code').value.trim();
  if (!/^\d{6}$/.test(code)) { $('tf-err').textContent = 'enter the 6-digit code'; return; }
  const r = await fetch('/api/totp/disable', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const j = await r.json();
  if (!r.ok) { $('tf-err').textContent = j.error || 'failed'; return; }
  $('tf-code').value = '';
  await tfRefresh();
};

// ---------- keyboard ----------
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); setPanelHidden(!header.classList.contains('hidden')); }
  // Esc detaches only when the terminal is NOT focused (Esc is a normal key inside TUIs).
  // Not during a +New boot-reveal: the hidden attach is still waiting for output, and
  // Esc must not tear it down (the modal's Cancel reveals it instead).
  if (e.key === 'Escape' && active && !term.isActive && !bootReveal) detach();
});

// ---------- keyboard focus (both views) ----------
// The map, the map buttons, the sidebar and the window chrome are not
// focusable — clicking them sends keyboard focus to <body>, and physical typing
// then silently stops working (the ⌨ virtual keyboard still works: it goes
// server-side). The terminal is the star in both views: any click that is not
// aimed at a real input or an open dialog returns keyboard focus to the
// terminal, so typing always works. (In Town view this also covers the map and
// the floating window's chrome; in List view it covers the sidebar and header.)
document.addEventListener('click', (e) => {
  if (!active) return;
  if (e.target.closest('input, textarea, select')) return; // a real input keeps the keyboard
  // a dialog is open — or was just opened by this very click (the button that
  // opens it sits OUTSIDE the backdrop, so test the backdrop, not the target)
  if (document.querySelector('#modal-bg.open, #cfg-bg.open, #rn-bg.open, #keys-bg.open')) return;
  term.focus();
});
// clicking the terminal itself (its xterm surface) must keep / restore focus —
// mousedown fires before the browser's default focus move, so re-assert here.
$('term').addEventListener('mousedown', () => { if (active) term.focus(); });
// safety net for the physical keyboard: on slow/remote hosts the terminal's
// textarea can lose focus (the initial focus is dropped before the container is
// painted). If a key lands on <body> while a session is active, re-assert focus
// and re-dispatch printable keys so the first keystroke after a focus drop is
// not lost. (The ⌨ virtual keyboard is unaffected: it goes server-side.)
document.addEventListener('keydown', (e) => {
  if (!active) return;
  if (e.target.closest('input, textarea, select')) return; // a real input keeps the keyboard
  if (document.querySelector('#modal-bg.open, #cfg-bg.open, #rn-bg.open, #keys-bg.open')) return;
  const ae = document.activeElement;
  if (ae && ae.classList && ae.classList.contains('xterm-helper-textarea')) return; // already focused
  term.focus();
  // re-dispatch plain printable keys (no Ctrl/Alt/Meta) so they aren't dropped —
  // modifier combos are left to the browser to avoid double-firing shortcuts
  if (e.key && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
    const ta = document.activeElement;
    if (ta && ta !== e.target) {
      ta.dispatchEvent(new KeyboardEvent('keydown', {
        key: e.key, code: e.code, shiftKey: e.shiftKey,
        repeat: e.repeat, location: e.location,
        bubbles: true, cancelable: true,
      }));
    }
  }
});

// ---------- phone shortcuts (⎋ / Pg↑ / Pg↓, right of +New) ----------
// phones have no Esc / PageUp / PageDown keys. ⎋ is injected server-side with
// `tmux send-keys` (over ssh for remote hosts): tapping the button blurs the
// terminal, so xterm's own input path can't be used — and its paste() would wrap
// the byte in bracketed-paste markers, which vim & co. treat as a literal paste,
// not an Esc key.
function sendKeys(keys) {
  if (active && active.ws.readyState === WebSocket.OPEN) {
    active.ws.send(JSON.stringify({ type: 'send-keys', keys }));
    return true;
  }
  return false; // no live attach (or ws still connecting) — nothing was sent
}
$('btn-esc').onclick = () => sendKeys(['Escape']);

// Pg↑/Pg↓: normal screen → page the xterm scrollback (like the PageUp/PageDown
// keys — same call the two-finger touch handler uses). Alternate screen (vim,
// less, TUIs) has NO xterm scrollback — send the real PageUp/PageDown key to
// the app via tmux send-keys, like a real terminal would.
function pageScroll(dir) { // dir: -1 = up, +1 = down
  if (!active) return;
  if (term.buffer.active === term.buffer.alternate) sendKeys(dir < 0 ? ['Pageup'] : ['Pagedown']);
  else term.scrollLines(dir, term.rows);
}
$('btn-pgup').onclick = () => pageScroll(-1);
$('btn-pgdn').onclick = () => pageScroll(1);
$('t-detach').onclick = detach; // ✕ in the termbar — the only detach on phones (⎋ now sends Esc)
$('t-new-win').onclick = newWindow; // ＋ in the termbar — tmux new-window in the attached session

// ---------- key palette (⌨) ----------
// floating panel of keys sent via tmux send-keys (server-side) — for keys the
// on-screen keyboard can't produce. Stays open for repeat sends (the backdrop is
// click-through, so the terminal stays usable); closes on ✕ or ⌨ again.
// Drag the header to move, the corner handle to resize (width and height).
// Geometry is remembered in localStorage.
// Two pages: “special” (F1–F4, Tab/Shift+Tab, Alt+m, Enter, Ctrl+C, PgUp/PgDn,
// arrows) and “abc” (classical keyboard: F1–F10, Esc+numbers+Backspace, QWERTY,
// and a bottom row of Shift/Ctrl/Alt + a wide Space, with Enter/Del below (Ins was removed).
// Page 2 combos: hold a modifier 2 s to lock it (it stays lit, haptic tick);
// tap a key to send the combo (C-c, M-x, S-a); tap the locked modifier again to
// unlock. Shift alone → literal uppercase (S-a → 'A'); with Ctrl/Alt locked,
// shift is dropped (C-S-x is meaningless in a terminal).
const keysBg = $('keys-bg');
const keysPanel = $('keys-panel');
const KEYS_MIN_W = 250, KEYS_MIN_H = 124; // min height: header + tabs + one row of keys (body scrolls below that)
const keysMaxW = () => Math.min(560, innerWidth * 0.92);
const keysMaxH = () => innerHeight - 8;
let keysGeom = null;
try { keysGeom = JSON.parse(localStorage.getItem('wh-keys-geom') || 'null'); } catch {}
function clampKeys() {
  const vw = innerWidth, vh = innerHeight;
  keysGeom.w = Math.min(Math.max(keysGeom.w, KEYS_MIN_W), keysMaxW());
  keysGeom.h = Math.min(Math.max(keysGeom.h, KEYS_MIN_H), keysMaxH());
  keysPanel.style.width = keysGeom.w + 'px';
  keysPanel.style.height = keysGeom.h + 'px';
  keysGeom.x = Math.min(Math.max(4, keysGeom.x), vw - keysGeom.w - 4);
  keysGeom.y = Math.min(Math.max(4, keysGeom.y), vh - keysGeom.h - 4);
  keysPanel.style.left = keysGeom.x + 'px';
  keysPanel.style.top = keysGeom.y + 'px';
}
$('btn-keys').onclick = () => {
  if (keysBg.classList.contains('open')) { keysBg.classList.remove('open'); return; }
  keysBg.classList.add('open');
  if (!keysGeom || typeof keysGeom.x !== 'number') {
    // first open: adopt the CSS default (top center, below the notch)
    const r = keysPanel.getBoundingClientRect();
    keysGeom = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  } else if (typeof keysGeom.h !== 'number') {
    // geometry saved before height-resize existed: adopt the natural height
    keysPanel.style.height = 'auto';
    keysGeom.h = keysPanel.offsetHeight;
  }
  keysPanel.style.transform = 'none'; // geometry is now absolute px
  clampKeys();
};
$('keys-close').onclick = () => keysBg.classList.remove('open');
function keysDrag(handle, apply) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return; // ✕ sits inside the drag header
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY;
    const g0 = { ...keysGeom };
    const move = (ev) => { apply(g0, ev.clientX - sx, ev.clientY - sy); clampKeys(); };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      saveKeysGeom();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}
keysDrag($('keys-head'), (g0, dx, dy) => { keysGeom.x = g0.x + dx; keysGeom.y = g0.y + dy; });
keysDrag($('keys-resize'), (g0, dx, dy) => { keysGeom.w = g0.w + dx; keysGeom.h = g0.h + dy; });
window.addEventListener('resize', () => { if (keysBg.classList.contains('open')) clampKeys(); });
function saveKeysGeom() { try { localStorage.setItem('wh-keys-geom', JSON.stringify(keysGeom)); } catch {} }

// ---------- page 2: classical keyboard ----------
// letters/digits/F/specials send as-is (lowercase; a locked Shift uppercases).
// Shift/Alt/Ctrl are LOCKABLE: hold 2 s to lock (it stays lit), tap a key to
// send the combo, tap the locked modifier again to unlock.
const LOCK_MS = 2000;
const keysLocked = { C: false, M: false, S: false };
function comboName(base) {
  let mods = '';
  if (keysLocked.C) mods += 'C-';
  if (keysLocked.M) mods += 'M-';
  if (keysLocked.S && !mods) mods = 'S-'; // shift alone; dropped under C/M
  return mods + base;
}
function setLock(mod, on) {
  keysLocked[mod] = on;
  document.querySelector(`#keys-mods2 button[data-mod="${mod}"]`).classList.toggle('locked', on);
  try { navigator.vibrate && navigator.vibrate(30); } catch {}
}
function keysPage(n) {
  for (const p of document.querySelectorAll('.keys-page')) p.classList.toggle('on', p.id === 'keys-page' + n);
  for (const b of $('keys-tabs').querySelectorAll('button')) b.classList.toggle('on', b.dataset.page === n);
  if (n === '2' && keysGeom && keysGeom.w < 300) { keysGeom.w = 300; clampKeys(); saveKeysGeom(); } // 10 columns need room
}
$('keys-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-page]');
  if (b) keysPage(b.dataset.page);
});
for (const b of $('keys-page2').querySelectorAll('button[data-key], button[data-mod]')) {
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault(); // no selection / context menu / click synthesis — we handle it all
    const isMod = !!b.dataset.mod;
    let longPressed = false;
    const timer = isMod ? setTimeout(() => {
      longPressed = true;
      setLock(b.dataset.mod, !keysLocked[b.dataset.mod]);
    }, LOCK_MS) : null;
    const up = () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (longPressed) return; // the hold already toggled the lock; the release is not a tap
      if (isMod) {
        if (keysLocked[b.dataset.mod]) setLock(b.dataset.mod, false); // tap on a locked modifier: unlock
        else { b.classList.add('sent'); setTimeout(() => b.classList.remove('sent'), 150); } // hint: hold to lock
        return;
      }
      const name = comboName(b.dataset.key);
      if (!sendKeys([name])) return; // not sent → no misleading flash
      b.classList.add('sent');
      setTimeout(() => b.classList.remove('sent'), 150);
    };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}
// the 2 s hold must not bring up the browser's context menu
keysPanel.addEventListener('contextmenu', (e) => e.preventDefault());
for (const b of $('keys-grid').querySelectorAll('button'))
  b.onclick = () => {
    if (!sendKeys([b.dataset.key])) return; // not sent → no misleading flash
    b.classList.add('sent'); // brief flash: the key was sent (the app may still not react)
    setTimeout(() => b.classList.remove('sent'), 150);
  };

refresh();

