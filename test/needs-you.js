'use strict';
// "Needs you" badge test: the 🔔 counts sessions that are IDLE and that you have not
// looked at — the same state the Space view shows as a minion standing still.
// It used to be derived from activity TRANSITIONS observed while the page was open, so
// three minions doing nothing could show "🔔 1": the two that had already settled when
// the page loaded were never flagged. This drives the state machine directly.
// Run with: node test/needs-you.js   (also invoked by `npm test`)
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

// --- permissive DOM element (same shape as test/listing.js: getElementById must NOT
// fabricate, app.js asks for optional ids and treats null as "not there yet") ---
function makeEl(tag) {
  const el = {
    tagName: (tag || 'div').toUpperCase(),
    children: [], dataset: {}, style: {}, hidden: false,
    classList: {
      _s: new Set(),
      add(...c) { c.forEach((x) => this._s.add(x)); },
      remove(...c) { c.forEach((x) => this._s.delete(x)); },
      toggle(c, f) { const on = f === undefined ? !this._s.has(c) : !!f; on ? this._s.add(c) : this._s.delete(c); return on; },
      contains(c) { return this._s.has(c); },
    },
    _text: '', innerHTML: '', value: '', checked: false, disabled: false, title: '',
    append(...n) { this.children.push(...n); },
    appendChild(n) { this.children.push(n); return n; },
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this); this.parentElement = null; },
    removeChild(n) { this.children = this.children.filter((c) => c !== n); return n; },
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, getAttribute() { return null; },
    querySelector() { return makeEl('div'); }, querySelectorAll() { return []; },
    getBoundingClientRect() { return { width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 }; },
    focus() {}, blur() {}, click() {}, closest() { return null; }, matches() { return false; },
    cloneNode() { return makeEl(tag); },
    insertBefore(n) { n.parentElement = this; this.children.unshift(n); return n; },
  };
  Object.defineProperty(el, 'id', {
    get() { return el._id || ''; },
    set(v) { el._id = String(v); if (el._id) elements[el._id] = el; },
  });
  Object.defineProperty(el, 'textContent', {
    get() { return el.children.map((c) => c.textContent).join('') || el._text; },
    set(v) { el.children.length = 0; el._text = v === undefined || v === null ? '' : String(v); },
  });
  return el;
}
const elements = {};
const documentStub = {
  getElementById: (id) => elements[id] || null,
  createElement: (t) => makeEl(t),
  createTextNode: (t) => ({ textContent: t }),
  addEventListener() {}, removeEventListener() {},
  documentElement: makeEl('html'), body: makeEl('body'), head: makeEl('head'),
  querySelector: () => makeEl('div'), querySelectorAll: () => [],
};
const HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
for (const m of HTML.matchAll(/\bid="([^"]+)"/g)) { const e = makeEl('div'); e.id = m[1]; }

const storage = {};
const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  document: documentStub,
  localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = String(v); }, removeItem: (k) => { delete storage[k]; } },
  WebSocket: class { constructor() { this.readyState = 0; } send() {} close() {} addEventListener() {} removeEventListener() {} },
  Terminal: class { constructor(o) { this.options = o || {}; this.rows = 24; this.cols = 80; } loadAddon() {} open() {} write() {} reset() {} focus() {} blur() {} dispose() {} on() { return { dispose() {} }; } onData() { return { dispose() {} }; } get textarea() { return makeEl('textarea'); } },
  FitAddon: { FitAddon: function () {} },
  fetch: () => Promise.resolve({ ok: false, status: 0, json: () => Promise.resolve({}), text: () => Promise.resolve('') }),
  location: { href: 'http://localhost/', origin: 'http://localhost', protocol: 'http:', host: 'localhost' },
  navigator: { onLine: true, language: 'en' },
  requestAnimationFrame: (cb) => setTimeout(cb, 0), cancelAnimationFrame: (id) => clearTimeout(id),
  performance: { now: () => Date.now() },
  URL, URLSearchParams, JSON, Math, Date, Promise, Set, Map, Array, Object, String, Number, Boolean, RegExp, Error,
  addEventListener() {}, removeEventListener() {},
};
sandbox.window = sandbox; sandbox.globalThis = sandbox; sandbox.self = sandbox;
const ctx = vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
// app.js's own boot: no polling timers, no town art, no WS — keep the state only
vm.runInContext(`
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  townView = null;
`, ctx);

const call = (expr) => vm.runInContext(expr, ctx);
let failed = 0;
function check(name, cond, extra) { console.log((cond ? '  ok  ' : 'FAIL  ') + name + (cond || !extra ? '' : '  → ' + extra)); if (!cond) failed++; }

// one poll: hand app.js a host list, run the derive, return the flagged keys (sorted)
const rows = (spec) => spec.map(([name, activity]) => ({ name, activity: !!activity, attached: 0, cwd: '/x' }));
const poll = (hosts) => call(`hosts = ${JSON.stringify(hosts.map((h) => ({ name: h.name, state: h.state || 'ok', sessions: rows(h.sessions) })))};
  updateNeedsYou(); JSON.stringify([...needsYou].sort())`);
const keys = (json) => JSON.parse(json);
const badge = () => { call('renderNeedsYouBadge()'); const el = elements['needs-you']; return { text: el.textContent, off: el.classList.contains('off'), title: el.title }; };
const H = (sessions, name = 'lab', state = 'ok') => ({ name, state, sessions });
// each section starts from a clean slate: no flags, no acknowledgements, nothing open
const resetS = 'needsYou.clear(); needsYouAck.clear(); needsYouArmed.clear(); active = null; tabs = []; splitActive = null; filterNeedsYou = false;';

console.log('# needs-you: idle sessions count (the "3 idle minions, 🔔 1" bug)');
call(resetS);

// cold page: every idle session already awaits you — this is what Space view draws as
// "minion doing nothing", so the badge must agree with the scene
let k = keys(poll([H([['one', false], ['two', false], ['three', false]])]));
check('cold page, 3 idle sessions → 3 flagged', k.length === 3, k.join(','));
let b = badge();
check('badge shows 🔔 3', b.text === '🔔 3' && b.off === false, b.text);
check('badge tooltip says idle and waiting', /3 sessions idle and waiting for your input/.test(b.title), b.title);

// a working session is not waiting for you
k = keys(poll([H([['one', true], ['two', false], ['three', false]])]));
check('a session that is working is not flagged', k.length === 2 && !k.includes('lab:one'), k.join(','));

// it settles → it needs you again
k = keys(poll([H([['one', false], ['two', false], ['three', false]])]));
check('it settles → flagged again', k.length === 3 && k.includes('lab:one'), k.join(','));

console.log('# needs-you: looking at a session acknowledges it');
call(resetS);
poll([H([['one', false], ['two', false]])]); // two idle sessions flagged, both to be looked at

call('markSeen("lab:one")'); // attach
k = keys(poll([H([['one', false], ['two', false], ['three', false]])]));
check('attach clears it', k.length === 2 && !k.includes('lab:one'), k.join(','));
check('and it STAYS cleared while it is idle', keys(poll([H([['one', false], ['two', false], ['three', false]])])).length === 2);

// tmux repaints the whole pane on attach: that reads as "activity" for one window and
// must not be mistaken for the agent going back to work
k = keys(poll([H([['one', true], ['two', false], ['three', false]])]));
check('the attach repaint does not re-flag it', k.length === 2 && !k.includes('lab:one'), k.join(','));

// real work after a real idle window does re-arm it
keys(poll([H([['one', false], ['two', false], ['three', false]])]));        // idle for real → armed
keys(poll([H([['one', true], ['two', false], ['three', false]])]));         // works → un-acknowledged
k = keys(poll([H([['one', false], ['two', false], ['three', false]])]));    // settles
check('work after the acknowledgement asks for you again', k.length === 3 && k.includes('lab:one'), k.join(','));

console.log('# needs-you: a session you are watching is never flagged');

call(resetS);
call('active = { key: "lab:two" }');                                         // terminal open on 'two'
k = keys(poll([H([['one', false], ['two', false], ['three', false]])]));
check('the session open in the terminal is not flagged', k.length === 2 && !k.includes('lab:two'), k.join(','));
k = keys(poll([H([['one', false], ['two', true], ['three', false]])]));
check('...also while it works', k.length === 2 && !k.includes('lab:two'), k.join(','));
call('active = null');                                                       // close the terminal
k = keys(poll([H([['one', false], ['two', false], ['three', false]])]));
check('closing the terminal leaves it acknowledged', k.length === 2 && !k.includes('lab:two'), k.join(','));
// tabs mode: every open tab counts as watching (the first terminal is `active`, the rest
// live in `tabs` — both have to be checked)
call(resetS);
call('active = null');
poll([H([['t1', false], ['t2', false], ['t3', false]])]);                    // all three flagged
call('tabs = [{ key: "lab:t1" }, { key: "lab:t3" }]');
k = keys(poll([H([['t1', false], ['t2', false], ['t3', false]])]));
check('open tabs count as watching too', k.length === 1 && k[0] === 'lab:t2', k.join(','));
call('tabs = []');
k = keys(poll([H([['t1', false], ['t2', false], ['t3', false]])]));
check('closing the tabs leaves them acknowledged', k.length === 1 && k[0] === 'lab:t2', k.join(','));
// split view owns session clicks: an open split pane is a terminal you are watching
call('splitActive = { key: "lab:t2" }');
k = keys(poll([H([['t1', false], ['t2', false], ['t3', false]])]));
check('an open split pane counts as watching too', k.length === 0, k.join(','));
call(resetS);

console.log('# needs-you: pruning');

poll([H([['nine', false]])]);
k = keys(poll([H([['nine', false], ['ten', false]])]));
check('two idle sessions are flagged', k.length === 2 && k[0] === 'lab:nine' && k[1] === 'lab:ten', k.join(','));
k = keys(poll([H([['ten', false]])]));
check('a session that disappears is dropped', k.length === 1 && k[0] === 'lab:ten', k.join(','));
k = keys(poll([H([], 'lab', 'offline')]));
check('a host that goes offline keeps its marks (no churn)', k.length === 1 && k[0] === 'lab:ten', k.join(','));
k = keys(poll([H([['ten', false], ['eleven', false]])]));
check('the host answers again → the live data wins', k.length === 2 && k[1] === 'lab:ten', k.join(','));
k = keys(poll([H([], 'lab', 'ok')]));
check('no session at all → empty', k.length === 0, k.join(','));
check('an empty set clears the list filter', call('filterNeedsYou = true; updateNeedsYou(); filterNeedsYou') === false);
b = badge();
check('empty badge is hidden and says so', b.off === true && b.text === '🔔' && /No session is waiting/.test(b.title), JSON.stringify(b));

// two hosts: the key is host-qualified (same session name on two hosts = 2 sessions)
k = keys(poll([H([['pi', false]], 'a'), H([['pi', false]], 'b')]));
check('same name on two hosts → two flags', k.length === 2 && k[0] === 'a:pi' && k[1] === 'b:pi', k.join(','));

console.log('# index.html wiring');
check('#needs-you element exists', /id="needs-you"/.test(HTML));
check('the badge is a button (keyboard reachable)', /<button[^>]*id="needs-you"/.test(HTML));

if (failed) { console.log(`\n${failed} check(s) FAILED`); process.exit(1); }
console.log('\nall checks passed');
process.exit(0);
