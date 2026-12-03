'use strict';
// setup.js smoke test: the module must LOAD (a syntax error here breaks
// `tmux-webhub setup` / `uninstall` via server.js's require) and its generated
// systemd unit must carry the critical directives.
// Run with: node test/setup.js   (also invoked by `npm test`)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
// Regression guard: d817e32 shipped unescaped backticks inside unitContent()'s
// template literal, so requiring this module threw a SyntaxError.
const setup = require(path.join(ROOT, 'setup.js'));

test('setup.js loads and exports main + unitContent', () => {
  assert.ok(setup && typeof setup === 'object', 'setup.js must export an object');
  assert.equal(typeof setup.main, 'function', 'main must be a function');
  assert.equal(typeof setup.unitContent, 'function', 'unitContent must be a function (exported for this test)');
});

test('unitContent() renders a systemd user unit', () => {
  const unit = setup.unitContent({
    configDir: '/home/user/.config/tmux-webhub',
    configFile: '/home/user/.config/tmux-webhub/config.json',
    exe: '/usr/bin/node',
    args: ['/opt/tmux-webhub/server.js'],
  });
  assert.equal(typeof unit, 'string');
  assert.ok(unit.length > 0, 'unit must not be empty');

  // unit sections
  assert.match(unit, /^# tmux-webhub — systemd user unit/);
  assert.match(unit, /\[Unit\]/);
  assert.match(unit, /\[Service\]/);
  assert.match(unit, /\[Install\]/);
  assert.match(unit, /WantedBy=default\.target/);

  // the directives that matter for a restart not nuking every tmux session
  assert.match(unit, /^KillMode=process$/m, 'KillMode=process must be present');

  // rendered values, not unreplaced placeholders
  assert.match(unit, /^WorkingDirectory=\/home\/user\/\.config\/tmux-webhub$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.ok(unit.includes('/usr/bin/node'), 'ExecStart must include the executable');
  assert.ok(unit.includes('/opt/tmux-webhub/server.js'), 'ExecStart must include the server path');
  assert.ok(!unit.includes('${'), 'no unrendered template placeholders');
  assert.ok(!unit.includes('undefined'), 'no "undefined" leaked into the unit');
});

test('unitContent() renders PC_CONFIG_FILE with and without spaces', () => {
  const plain = setup.unitContent({
    configDir: '/tmp/cfg', configFile: '/tmp/cfg/config.json', exe: 'node', args: ['s.js'],
  });
  assert.match(plain, /^Environment=PC_CONFIG_FILE=\/tmp\/cfg\/config\.json$/m, 'no quotes when the path has no spaces');

  const spaced = setup.unitContent({
    configDir: '/tmp/my cfg', configFile: '/tmp/my cfg/config.json', exe: 'node', args: ['s.js'],
  });
  assert.match(spaced, /^Environment="PC_CONFIG_FILE=\/tmp\/my cfg\/config\.json"$/m, 'quoted when the path has spaces');
});

test('unitContent() renders literal backticks in its comments', () => {
  // The backticks in the KillMode explanation are Markdown for the reader, they
  // must survive as literal backticks — this is the exact spot d817e32 broke.
  const unit = setup.unitContent({
    configDir: '/tmp/c', configFile: '/tmp/c/config.json', exe: 'node', args: ['s.js'],
  });
  assert.ok(unit.includes('`tmux attach-session`'), 'literal `tmux attach-session` must appear in the unit comments');
  assert.ok(unit.includes('`mixed`'), 'literal `mixed` must appear in the unit comments');
});

// install.sh is the `curl … | sh` entry point documented in the README: a shell
// syntax error there means the one-liner dies before doing anything at all.
test('install.sh parses as POSIX sh', () => {
  const r = spawnSync('sh', ['-n', path.join(ROOT, 'install.sh')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('install.sh --help works when piped (under curl | sh, $0 is "sh")', () => {
  // Piping means there is no file to sed the help out of — it has to be embedded.
  const script = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8');
  const r = spawnSync('sh', ['-s', '--', '--help'], { input: script, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--no-setup/, 'help must list the options');
});

test('install.sh rejects an unknown option instead of guessing', () => {
  const r = spawnSync('sh', [path.join(ROOT, 'install.sh'), '--nope'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown option/);
});

// An install that ends with `"hosts": []` renders an empty dashboard, i.e. it looks
// broken the first time you open it. Fresh configs must seed this machine; an existing
// host list must never be touched.
test('setup seeds a localhost host in a fresh config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twh-setup-'));
  // cwd + HOME are the test's own: setup looks for a config to migrate in cwd, in
  // the installed unit and in ~/.tmux-webhub — the repo checkout has one, and
  // migrating it would make this test assert the developer's hosts.
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'server.js'), 'setup', '--no-systemd', '--dry-run', '--config-dir', dir], { encoding: 'utf8', cwd: dir, env: { ...process.env, HOME: dir } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /"hosts": \[/, 'the written config must carry a host list');
    assert.match(r.stdout, /"name": "localhost"/, 'a fresh config seeds this machine');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('setup keeps the host list of an existing config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twh-setup-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ token: 'x'.repeat(64), hosts: [{ name: 'station2', ssh: 'u@host' }] }));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'server.js'), 'setup', '--no-systemd', '--dry-run', '--force', '--config-dir', dir], { encoding: 'utf8', cwd: dir, env: { ...process.env, HOME: dir } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /station2/, 'existing hosts survive a re-run');
    assert.ok(!/"name": "localhost"/.test(r.stdout), 'no localhost is injected next to real hosts');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
