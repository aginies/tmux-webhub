#!/bin/sh
# tmux-webhub installer — the script behind
#   curl -fsSL https://raw.githubusercontent.com/aginies/tmux-webhub/master/install.sh | sh
#
# It does three things, and nothing else:
#   1. checks the prerequisites (node ≥ 20, npm, tmux, openssl)
#   2. `npm install -g tmux-webhub` — and, instead of telling you to re-run the
#      whole script under sudo, falls back to a per-user prefix when the global
#      one is not writable
#   3. runs `tmux-webhub setup`: config in ~/.tmux-webhub (token generated, cert
#      paths pinned), a systemd *user* unit pointing at this install, enabled —
#      then prints the URL and the token.
#
# Being piped into sh means stdin is this script, so anything interactive is read
# from /dev/tty instead (see run_setup).
#
# Options (after `sh -s --`, or when running the file directly):
#   --version <v>     install a specific version (default: the published latest)
#   --prefix <dir>    npm prefix for the fallback install (default ~/.npm-global)
#   --no-setup        install only; print the setup command to run later
#   --yes, -y         non-interactive setup (accept the defaults)
#   --no-systemd      pass through to setup: no unit, just the config
#   --dry-run         print the commands that would run, change nothing
#   --uninstall       remove it again (delegates to `tmux-webhub uninstall`)
#   -h, --help        this help
set -eu

VERSION=''
PREFIX=''
DO_SETUP=1
ASSUME_YES=0
DRY=0
UNINSTALL=0
NO_SYSTEMD=0

say() { printf '%s\n' "$*"; }
step() { printf '\n\033[1m==> %s\033[0m\n' "$*" 2>/dev/null || printf '\n==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
# Help text is embedded (not sed-ed out of $0): under `curl | sh`, $0 is "sh" and
# there is no file to read.
usage() {
  cat <<'EOF'
tmux-webhub installer

  curl -fsSL https://raw.githubusercontent.com/aginies/tmux-webhub/master/install.sh | sh

Checks node >= 20 / npm / tmux / openssl, installs the npm package (falling back
to ~/.npm-global when the global prefix is not writable) and runs
`tmux-webhub setup` (config in ~/.tmux-webhub, systemd user unit, URL + token).

Options:
  --version <v>   install a specific version (default: the published latest)
  --prefix <dir>  npm prefix for the fallback install (default ~/.npm-global)
  --no-setup      install only; print the setup command to run later
  --yes, -y       non-interactive setup (accept the defaults)
  --no-systemd    pass through to setup: no unit, just the config
  --dry-run       print the commands that would run, change nothing
  --uninstall     remove it again (delegates to `tmux-webhub uninstall`)
  -h, --help      this help
EOF
}
# [ -r /dev/tty ] is true even with no controlling terminal (ENXIO on open), so
# actually open it: that is what decides between an interactive and --yes setup.
have_tty() { ( : < /dev/tty ) 2>/dev/null; }
run() {
  if [ "$DRY" = 1 ]; then printf '  + %s\n' "$*"; return 0; fi
  "$@"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) [ $# -ge 2 ] || die '--version needs a value'; VERSION="$2"; shift 2 ;;
    --version=*) VERSION="${1#--version=}"; shift ;;
    --prefix) [ $# -ge 2 ] || die '--prefix needs a value'; PREFIX="$2"; shift 2 ;;
    --prefix=*) PREFIX="${1#--prefix=}"; shift ;;
    --no-setup) DO_SETUP=0; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --no-systemd) NO_SYSTEMD=1; shift ;;
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

# ---------- 1. prerequisites ----------
step 'Checking prerequisites'
# Everything here is per-user: a root run would own the config, the unit and the
# cert, and `systemctl --user` for root is not the service the user wants.
[ "$(id -u)" = 0 ] && warn 'running as root — config/cert/unit land in /root/.tmux-webhub; run as your own user instead'
have node || die 'node is not installed — install Node.js ≥ 20 first (https://nodejs.org, or your distro package)'
NODE_V="$(node -v)"
NODE_MAJOR="${NODE_V#v}"; NODE_MAJOR="${NODE_MAJOR%%.*}"
case "$NODE_MAJOR" in ''|*[!0-9]*) die "cannot parse node version: $NODE_V" ;; esac
[ "$NODE_MAJOR" -ge 20 ] || die "node $NODE_V is too old — tmux-webhub needs ≥ 20 (it uses the built-in test runner and modern APIs)"
say "node $NODE_V"
have npm || die 'npm is not installed (it ships with node — check your PATH or your distro nodejs package)'
say "npm $(npm -v)"
# tmux is needed on every host that serves sessions; openssl for the self-signed
# cert. Both are missing-at-runtime problems, not install blockers, so warn only.
have tmux || warn 'tmux not found — install it on this host (the dashboard needs it to list/create sessions)'
have openssl || warn 'openssl not found — the self-signed TLS cert cannot be generated (set "tls": false or provide cert/key)'
have systemctl || warn 'systemctl not found — setup will skip the systemd user unit'
# node-pty ships prebuilt binaries for macOS and Windows only: on Linux `npm
# install` compiles it, and a missing toolchain turns that into a wall of node-gyp
# output. Say it up front (and in the distro package names people actually type).
if [ "$(uname -s)" = Linux ]; then
  missing=''
  have python3 || missing="$missing python3"
  have make || missing="$missing make"
  { have c++ || have g++; } || missing="$missing c++"
  [ -z "$missing" ] || warn "node-pty is compiled from source on Linux and needs:$missing (plus your node's headers — Debian/Ubuntu: build-essential python3; openSUSE: gcc-c++ make python3 nodejs-devel)"
fi

BIN=''
if have tmux-webhub; then
  BIN="$(command -v tmux-webhub)"
  say "tmux-webhub already installed at $BIN — updating"
fi

if [ "$UNINSTALL" = 1 ]; then
  [ -n "$BIN" ] || die 'tmux-webhub is not installed (nothing to uninstall)'
  step 'Uninstalling'
  if [ "$ASSUME_YES" = 1 ] || ! { [ -t 0 ] || have_tty; }; then run "$BIN" uninstall --yes
  elif [ -t 0 ]; then run "$BIN" uninstall
  else run "$BIN" uninstall < /dev/tty; fi
  say 'Done.'
  exit 0
fi

# ---------- 2. install ----------
# The package name is quoted as one argv element; it is never re-split.
if [ -n "$VERSION" ]; then PKG="tmux-webhub@$VERSION"; else PKG='tmux-webhub'; fi
step "Installing $PKG"
# Plain `npm install -g` first: it is what the documentation says, and on a
# node installed globally (or a root shell) it just works. The fallback exists
# because EACCES on /usr/lib/node_modules is the single most common failure, and
# sudo'ing the *whole script* would then install npm's files as root next to a
# user-owned config.
install_ok=1
run npm install -g "$PKG" || install_ok=0
if [ "$install_ok" = 0 ]; then
  # NOT ~/.local: setup.js offers a "stable link" at ~/.local/bin/tmux-webhub, and
  # installing the package there too would make it symlink that file to itself.
  [ -n "$PREFIX" ] || PREFIX="$HOME/.npm-global"
  warn "global install failed — retrying into $PREFIX (a per-user prefix needs no root)"
  say "  hint: if you meant the global one, fix its permissions or run 'npm install -g $PKG' yourself"
  run npm install -g --prefix "$PREFIX" "$PKG" || die "npm install failed — see the output above"
  case ":$PATH:" in
    *":$PREFIX/bin:"*) ;;
    *) warn "$PREFIX/bin is not in your PATH — add it (export PATH=\"$PREFIX/bin:\$PATH\") or tmux-webhub will not be found in new shells" ;;
  esac
fi

# Locate the installed binary: with a custom prefix it is not on PATH yet.
if [ "$DRY" = 1 ]; then
  BIN='tmux-webhub'
else
  if [ -n "$PREFIX" ]; then BIN="$PREFIX/bin/tmux-webhub"; fi
  if [ ! -x "$BIN" ]; then
    NPM_PREFIX="$(npm config get prefix 2>/dev/null || true)"
    if [ -n "$NPM_PREFIX" ] && [ -x "$NPM_PREFIX/bin/tmux-webhub" ]; then BIN="$NPM_PREFIX/bin/tmux-webhub"; fi
  fi
  if [ ! -x "$BIN" ]; then BIN="$(command -v tmux-webhub 2>/dev/null || true)"; fi
  [ -n "$BIN" ] && [ -x "$BIN" ] || die 'tmux-webhub was installed but the binary is not on PATH — find it with: npm bin -g'
fi
say "installed: $BIN"

# ---------- 3. setup ----------
run_setup() {
  set -- setup
  [ "$NO_SYSTEMD" = 1 ] && set -- "$@" --no-systemd
  # stdin is the piped script when this ran via curl | sh: give setup the
  # terminal instead, or it would read the rest of the script as its answers.
  if [ "$ASSUME_YES" = 1 ]; then run "$BIN" "$@" --yes
  elif [ -t 0 ]; then run "$BIN" "$@"
  elif have_tty; then run "$BIN" "$@" < /dev/tty
  else run "$BIN" "$@" --yes; fi
}

if [ "$DO_SETUP" = 1 ]; then
  step 'Configuring'
  run_setup
else
  step 'Skipping setup (--no-setup)'
  say "run it later with: $BIN setup"
fi

step 'Done'
if [ "$DO_SETUP" = 1 ]; then
  say 'Config  : ~/.tmux-webhub/config.json (the token was printed above)'
  say 'Logs    : journalctl --user -u tmux-webhub -f'
else
  say "Next    : $BIN setup"
fi
say 'Remove  : tmux-webhub uninstall   (or re-run this script with --uninstall)'
say 'Docs    : https://github.com/aginies/tmux-webhub'
