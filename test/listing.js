'use strict';
// "Listing status" test: the List-view feedback that says what the poll is doing.
// Loads public/app.js in a VM with a DOM stub (same shape as test/tabs-toggle.js)
// and drives the state logic of:
//   - #scan: hidden for a fast poll, "listing…" after 250 ms, "listing… 4s" once
//     it drags, "contacting hosts…" while the server's first poll is still busy
//   - #hosts-empty: why an empty panel is empty (listing / unreachable / no host /
//     config unreadable) and that it is never mistaken for a host group
// Run with: node test/listing.js   (also invoked by `npm test`)
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

// --- permissive DOM element (no replaceChildren: app.js must not need it) ---
// textContent behaves like the real thing: assigning it drops the children (app.js
// rebuilds #scan / #hosts-empty with `el.textContent = ''; el.append(...)`).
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
  // an element registered by id is reachable from getElementById, like the real DOM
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
// getElementById must NOT fabricate elements: app.js asks for optional ids
// (#hosts-empty, #scan's siblings) and treats null as "not there yet"
const elements = {};
const documentStub = {
  getElementById: (id) => elements[id] || null,
  createElement: (t) => makeEl(t),
  createTextNode: (t) => ({ textContent: t }),
  addEventListener() {}, removeEventListener() {},
  documentElement: makeEl('html'), body: makeEl('body'), head: makeEl('head'),
  querySelector: () => makeEl('div'), querySelectorAll: () => [],
};
// pre-create every element the real page has, so app.js's $() lookups resolve at load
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
function check(name, cond) { console.log((cond ? '  ok  ' : 'FAIL  ') + name); if (!cond) failed++; }

const scanEl = () => elements['scan'];
const scanText = () => scanEl().children.map((c) => c.textContent).join('') || scanEl().textContent;
// renderScan() rebuilds #scan from label only; the stub keeps appended nodes
const scanLabel = () => { call('renderScan()'); return scanEl().children.map((c) => c.textContent).join(''); };

console.log('# listing status (#scan)');

// idle: nothing in flight → hidden
check('idle: hidden, no text', call('renderScan(); document.getElementById("scan").hidden') === true && scanText() === '');

// a fast poll (round-trip under SCAN_BUSY_MS) must never show the label
call('scanStart()');
call('scanT0 = Date.now() - 120');
check('fast poll (120 ms): still hidden', scanEl().hidden === true && scanLabel() === '');
// the busy timer would fire at 250 ms; drive the same path by hand instead
call('if (scanBusyTimer) { clearTimeout(scanBusyTimer); scanBusyTimer = null; }');

// slow poll: label appears, no seconds yet
call('scanT0 = Date.now() - 600');
check('slow poll (600 ms): "listing…"', scanLabel() === 'listing…' && scanEl().hidden === false);
check('slow poll: not the amber wait state', scanEl().classList.contains('wait') === false);
check('slow poll: spinner + label = 2 nodes', scanEl().children.length === 2 && scanEl().children[0].dataset.role === undefined);
check('slow poll: tooltip names the poll cadence', /every 5 s/.test(scanEl().title));

// it drags: elapsed seconds, and the tooltip explains why
call('scanT0 = Date.now() - 4200');
check('dragging (4.2 s): "listing… 4s"', scanLabel() === 'listing… 4s');
check('dragging: tooltip says slow to answer', /slow to answer/.test(scanEl().title));

// the server's first poll is still busy → amber "contacting hosts…", stays after the answer
call('scanEnd(); scanServerPolling = true');
check('polling:true → "contacting hosts…"', scanLabel() === 'contacting hosts…' && scanEl().classList.contains('wait') === true);
check('polling:true → tooltip explains the first batch', /first batch/.test(scanEl().title));
call('scanServerPolling = false');
check('real list landed: hidden again', scanLabel() === '' && scanEl().hidden === true);

// the 1 Hz ticker stops itself once there is nothing to show (no permanent interval)
call('scanStart(); scanServerPolling = false; scanT0 = 0');
check('ticker stops when idle', call('scanTick(); scanTickTimer') === null);
call('if (scanBusyTimer) { clearTimeout(scanBusyTimer); scanBusyTimer = null; }');

console.log('# empty panel (#hosts-empty)');
const emptyText = () => {
  call('renderHostsEmpty()');
  const p = call('document.getElementById("hosts")').children.find((c) => c.id === 'hosts-empty');
  return p ? p.children.map((c) => c.textContent).join('') || p.textContent : null;
};
call('hosts = []; firstLoad = true; netFails = 0; scanServerPolling = false; configError = null');
check('first load: "listing hosts and tmux sessions…"', /listing hosts and tmux sessions/.test(emptyText()));
check('first load: spinner child', call('document.getElementById("hosts").children[0].children[0].className') !== undefined);
call('firstLoad = false');
check('no host configured: points at the gear', /no host in config\.json/.test(emptyText()));
call('netFails = 2');
check('unreachable: "server unreachable — retrying…"', /server unreachable/.test(emptyText()));
call('netFails = 0; configError = "Unexpected token"');
check('config unreadable: says so', /config\.json unreadable \(Unexpected token\)/.test(emptyText()));
call('configError = null');
call('scanServerPolling = true');
check('server first poll: back to "listing hosts…"', /listing hosts and tmux sessions/.test(emptyText()));
call('scanServerPolling = false; hosts = [{ name: "h", sessions: [] }]');
check('a host exists: placeholder removed', emptyText() === null);
check('placeholder never counted as a host group',
  call(`(() => { hosts = []; renderHostsEmpty(); const box = document.getElementById('hosts');
    return [...box.children].filter((g) => g.dataset.host).length === 0; })()`));

// static guard: the group scan in renderChips() must skip non-host children
const src = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
check('renderChips skips children without dataset.host', /if \(g\.dataset\.host\) groups\.set\(g\.dataset\.host, g\)/.test(src));

console.log('# index.html wiring');
check('#scan element exists (hidden by default)', /<span id="scan" hidden><\/span>/.test(HTML));
check('#scan is hidden in Space view', /body\.view-town #scan,/.test(HTML));
check('the label sits after the 🔔 (so it cannot shift it)', HTML.indexOf('id="scan"') > HTML.indexOf('id="needs-you"'));
const ids = [...HTML.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
check('no duplicate ids in index.html', new Set(ids).size === ids.length);

if (failed) { console.log(`\n${failed} check(s) FAILED`); process.exit(1); }
console.log('\nall checks passed');
// app.js may have left a polling timer behind — exit explicitly (see tabs-toggle.js)
process.exit(0);
