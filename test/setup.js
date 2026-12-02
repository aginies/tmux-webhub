'use strict';
// setup.js smoke test: the module must LOAD (a syntax error here breaks
// `tmux-webhub setup` / `uninstall` via server.js's require) and its generated
// systemd unit must carry the critical directives.
// Run with: node test/setup.js   (also invoked by `npm test`)
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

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
