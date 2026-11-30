#!/usr/bin/env bash
# SionnaRTStudio launcher.
#
#   ./studio.sh                 run everything locally (same as ./run.sh)
#   ./studio.sh --colab         3D frontend on this machine, ray tracing on a
#                               Google Colab GPU via the official Colab CLI
#
# --colab options:
#   --gpu T4|L4|A100|...        Colab accelerator (default: T4, free tier)
#   --session NAME              Colab session name (default: sionna-rt-studio)
#   --keep                      leave the Colab VM running on exit (faster
#                               restart, but keeps using your GPU quota)
#   --no-browser                don't open the browser automatically
#   --system-browser            open the app in your normal browser (xdg-open)
#                               instead of a dedicated, managed browser window
#   --logs                      follow the remote backend log and exit
#   --status                    show session + backend health and exit
#   --stop                      copy data to this machine, stop the VM, exit
#
# Browser: by default the app opens in a dedicated Brave/Chrome/Chromium
# instance with its own persistent profile (~/.local/share/sionna-rt-studio/
# browser-profile; override SRTS_BROWSER_PROFILE, binary SRTS_BROWSER). The
# launcher owns that instance and closes it, with all helper processes, on
# Ctrl+C or when the terminal is closed. Your normal browser is never touched.
#
# Data (experiment history, imported scenes) is stored on THIS machine in
# ./data (override: SRTS_LOCAL_DATA_DIR). A new VM is seeded from it, and the
# VM's state is copied back every 60 s (SRTS_SYNC_INTERVAL) and on exit.
#
# How it works: `colab new` allocates the VM, the backend/ folder is copied
# over SSH (colab ssh --proxy-mode), a Python venv with Sionna RT is built there
# once per VM, uvicorn is started on the VM, and `ssh -L` maps the remote
# backend port to localhost. The Vite frontend runs locally and proxies /api to
# that port, so the app itself is unchanged.
#
# Requirements on this machine: the Colab CLI (`uv tool install
# google-colab-cli`, signed in once), OpenSSH, an ed25519/ecdsa SSH key, Node 20+.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(pwd)"

# ── Local mode: unchanged behaviour ─────────────────────────────────────────
if [ "${1:-}" != "--colab" ]; then
  exec ./run.sh "$@"
fi
shift

GPU="T4"
SESSION="sionna-rt-studio"
KEEP=0
OPEN_BROWSER=1
SYSTEM_BROWSER=0
ACTION="run"
while [ $# -gt 0 ]; do
  case "$1" in
    --gpu)        GPU="${2:?--gpu needs a value}"; shift 2 ;;
    --session)    SESSION="${2:?--session needs a value}"; shift 2 ;;
    --keep)       KEEP=1; shift ;;
    --no-browser) OPEN_BROWSER=0; shift ;;
    --system-browser) SYSTEM_BROWSER=1; shift ;;
    --logs)       ACTION="logs"; shift ;;
    --status)     ACTION="status"; shift ;;
    --stop)       ACTION="stop"; shift ;;
    -h|--help)    sed -n '2,37p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "✗ Unknown option: $1  (see ./studio.sh --colab --help)"; exit 2 ;;
  esac
done

REMOTE_DIR="/content/sionna-rt-studio"
REMOTE_PORT=8000
FRONTEND_PORT="${SRTS_FRONTEND_PORT:-3000}"
RUN_DIR="${XDG_RUNTIME_DIR:-/tmp}/srts-$(id -u)"
mkdir -p "$RUN_DIR" && chmod 700 "$RUN_DIR"

say()  { printf '\033[1;36m[colab]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[colab] ⚠\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[colab] ✗\033[0m %s\n' "$*" >&2; exit 1; }

# ── Preconditions ───────────────────────────────────────────────────────────
COLAB_BIN="$(command -v colab || true)"
[ -n "$COLAB_BIN" ] || die "Colab CLI not found. Install it:  uv tool install google-colab-cli"
command -v ssh >/dev/null || die "OpenSSH client not found."
if [ ! -f "$HOME/.ssh/id_ed25519.pub" ] && [ ! -f "$HOME/.ssh/id_ecdsa.pub" ]; then
  die "No ed25519/ecdsa SSH key (Colab rejects RSA). Create one:  ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -N \"\""
fi

# Self-contained SSH settings: no ~/.ssh/config entry needed.
# A Colab runtime accepts only ONE SSH connection at a time (HTTP 429
# otherwise), so a single master connection carries the port forward and every
# remote command is multiplexed over it. Without a running master (e.g.
# --logs/--status from another terminal) commands open their own connection.
SSH_BASE=(
  -o "ProxyCommand=$COLAB_BIN ssh --proxy-mode -s $SESSION"
  -o User=root
  -o StrictHostKeyChecking=no
  -o UserKnownHostsFile=/dev/null
  -o LogLevel=ERROR
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=4
  -o "ControlPath=$RUN_DIR/cm-$SESSION"
)
SSH_CMD=("${SSH_BASE[@]}" -o ControlMaster=no)

rsh() { ssh "${SSH_CMD[@]}" colab-vm "$@"; }
master_alive() { ssh "${SSH_CMD[@]}" -O check colab-vm >/dev/null 2>&1; }

session_exists() {
  local out
  out="$("$COLAB_BIN" status -s "$SESSION" 2>&1 || true)"
  # `colab status` exits 0 even for a missing session, so read its message.
  ! printf '%s' "$out" | grep -qi "not found"
}

remote_health() { rsh "curl -sf -m 5 http://127.0.0.1:$REMOTE_PORT/api/health" 2>/dev/null; }

# ── Data persistence on THIS machine ────────────────────────────────────────
# The backend's experiment database and imported-scene cache live on the VM
# while it runs, but the durable copy is LOCAL_DATA_DIR (default ./data, the
# same folder ./run.sh uses, so local and Colab runs share one history).
#   start : a fresh VM is seeded from the local copy before the backend starts
#   run   : the VM state is pulled back every SYNC_INTERVAL seconds
#   exit  : a final pull runs before the VM is stopped
LOCAL_DATA_DIR="${SRTS_LOCAL_DATA_DIR:-$ROOT/data}"
REMOTE_DATA="$REMOTE_DIR/data"
SYNC_INTERVAL="${SRTS_SYNC_INTERVAL:-60}"
SYNC_LOCK="$RUN_DIR/sync-$SESSION.lock"

# rsync needs one command for its -e transport; wrap the SSH options.
SSH_WRAPPER="$RUN_DIR/ssh-$SESSION"
{
  printf '#!/bin/sh\nexec ssh'
  printf ' %q' "${SSH_CMD[@]}"
  printf ' "$@"\n'
} > "$SSH_WRAPPER"
chmod 700 "$SSH_WRAPPER"

rsync_vm() { rsync -a -e "$SSH_WRAPPER" "$@"; }

sqlite_snapshot() {   # sqlite_snapshot <src.db> <dst.db> — consistent copy, WAL included
  python3 - "$1" "$2" <<'PY'
import sqlite3, sys
src = sqlite3.connect(sys.argv[1])
dst = sqlite3.connect(sys.argv[2])
with dst:
    src.backup(dst)
dst.close()
src.close()
PY
}

ensure_remote_rsync() {
  rsh "command -v rsync >/dev/null 2>&1 || { apt-get -qq update >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y rsync >/dev/null; }"
}

seed_remote_data() {
  # Only a fresh VM is seeded. A VM kept with --keep already holds the newest
  # state, and a running backend must never have its database replaced.
  if rsh "test -f $REMOTE_DATA/.seeded"; then return 0; fi
  if remote_health >/dev/null; then
    rsh "mkdir -p $REMOTE_DATA && touch $REMOTE_DATA/.seeded"
    return 0
  fi
  (
    flock 9
    rsh "mkdir -p $REMOTE_DATA/scene-cache"
    if [ -f "$LOCAL_DATA_DIR/experiments.sqlite3" ]; then
      say "Restoring experiment history from $LOCAL_DATA_DIR ..."
      local snap="$RUN_DIR/seed-$SESSION.sqlite3"
      rm -f "$snap"
      sqlite_snapshot "$LOCAL_DATA_DIR/experiments.sqlite3" "$snap"
      rsync_vm "$snap" "colab-vm:$REMOTE_DATA/experiments.sqlite3"
      rm -f "$snap"
    fi
    if [ -d "$LOCAL_DATA_DIR/scene-cache" ] && [ -n "$(ls -A "$LOCAL_DATA_DIR/scene-cache" 2>/dev/null)" ]; then
      say "Restoring imported scenes ($(du -sh "$LOCAL_DATA_DIR/scene-cache" | cut -f1)) ..."
      rsync_vm --exclude='.staging-*' "$LOCAL_DATA_DIR/scene-cache/" "colab-vm:$REMOTE_DATA/scene-cache/"
    fi
    rsh "touch $REMOTE_DATA/.seeded"
  ) 9>"$SYNC_LOCK"
}

pull_data() {
  (
    flock 9
    # Never mirror a VM that was not seeded yet: an empty remote would wipe
    # the local copy.
    rsh "test -f $REMOTE_DATA/.seeded" 2>/dev/null || exit 1
    mkdir -p "$LOCAL_DATA_DIR/scene-cache"
    if rsh "cd $REMOTE_DATA && test -f experiments.sqlite3 && mkdir -p $REMOTE_DIR/sync \
            && python3 -c 'import sqlite3; s=sqlite3.connect(\"experiments.sqlite3\"); d=sqlite3.connect(\"$REMOTE_DIR/sync/experiments.tmp\"); s.backup(d); d.close(); s.close()' \
            && mv -f $REMOTE_DIR/sync/experiments.tmp $REMOTE_DIR/sync/experiments.sqlite3" 2>/dev/null; then
      rsync_vm "colab-vm:$REMOTE_DIR/sync/experiments.sqlite3" "$LOCAL_DATA_DIR/.experiments.incoming" || exit 1
      # The incoming file is a complete snapshot; stale local WAL files would
      # otherwise be replayed on top of it.
      rm -f "$LOCAL_DATA_DIR/experiments.sqlite3-wal" "$LOCAL_DATA_DIR/experiments.sqlite3-shm"
      mv -f "$LOCAL_DATA_DIR/.experiments.incoming" "$LOCAL_DATA_DIR/experiments.sqlite3"
    fi
    if rsh "test -d $REMOTE_DATA/scene-cache" 2>/dev/null; then
      rsync_vm --delete --exclude='.staging-*' "colab-vm:$REMOTE_DATA/scene-cache/" "$LOCAL_DATA_DIR/scene-cache/" || exit 1
    fi
  ) 9>"$SYNC_LOCK"
}

# ── One-shot actions ────────────────────────────────────────────────────────
case "$ACTION" in
  stop)
    if session_exists; then
      say "Saving data to $LOCAL_DATA_DIR ..."
      pull_data || warn "Could not copy data from the VM before stopping it."
    fi
    "$COLAB_BIN" stop -s "$SESSION" || true
    ssh "${SSH_CMD[@]}" -O exit colab-vm 2>/dev/null || true
    exit 0 ;;
  status)
    "$COLAB_BIN" status -s "$SESSION"
    if session_exists; then
      echo; echo "Backend health:"; remote_health || echo "  (backend not responding)"
      echo
    fi
    exit 0 ;;
  logs)
    session_exists || die "Session '$SESSION' is not running."
    exec ssh "${SSH_CMD[@]}" -t colab-vm "tail -n 200 -f $REMOTE_DIR/backend.log" ;;
esac

# ── Remote deployment (idempotent: safe to re-run on every reconnect) ───────
CODE_TAR="$RUN_DIR/backend.tar.gz"

build_code_bundle() {
  # Deterministic archive so its hash only changes when the code changes.
  tar -C "$ROOT" --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
      --exclude='__pycache__' --exclude='*.pyc' --exclude='backend/tests' \
      -cf - backend | gzip -n > "$CODE_TAR"
  CODE_HASH="$(sha256sum "$CODE_TAR" | cut -c1-16)"
  REQ_HASH="$(sha256sum backend/requirements.txt | cut -c1-16)"
}

deploy_backend() {
  build_code_bundle
  local remote_code_hash
  remote_code_hash="$(rsh "cat $REMOTE_DIR/.code_hash 2>/dev/null || true")"
  if [ "$remote_code_hash" != "$CODE_HASH" ]; then
    say "Uploading backend code ($(du -h "$CODE_TAR" | cut -f1)) ..."
    rsh "mkdir -p $REMOTE_DIR && rm -rf $REMOTE_DIR/backend.new && mkdir $REMOTE_DIR/backend.new \
         && tar -xzf - -C $REMOTE_DIR/backend.new \
         && rm -rf $REMOTE_DIR/backend && mv $REMOTE_DIR/backend.new/backend $REMOTE_DIR/backend \
         && rmdir $REMOTE_DIR/backend.new && echo $CODE_HASH > $REMOTE_DIR/.code_hash" < "$CODE_TAR"
  fi

  ensure_remote_rsync || warn "rsync is unavailable on the VM; data will not be synchronised."
  seed_remote_data || warn "Could not restore local data onto the VM."

  rsh "REMOTE_DIR=$REMOTE_DIR PORT=$REMOTE_PORT CODE_HASH=$CODE_HASH REQ_HASH=$REQ_HASH bash -s" <<'REMOTE'
set -euo pipefail
cd "$REMOTE_DIR"
log() { printf '\033[1;35m[vm]\033[0m %s\n' "$*"; }
healthy() { curl -sf -m 3 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; }

if ! command -v nvidia-smi >/dev/null 2>&1 || ! nvidia-smi >/dev/null 2>&1; then
  log "⚠ No NVIDIA GPU visible on the VM — Sionna will fall back to CPU (slow)."
fi

# Python environment: built once per VM, rebuilt when requirements.txt changes.
if [ ! -x .venv/bin/python ] || [ "$(cat .req_hash 2>/dev/null)" != "$REQ_HASH" ]; then
  log "Installing Sionna RT + backend dependencies (first start on this VM, ~1-3 min) ..."
  if ! command -v uv >/dev/null 2>&1; then
    python3 -m pip install -q uv
  fi
  rm -rf .venv
  uv venv -q .venv --python "$(command -v python3)"
  uv pip install -q --python .venv/bin/python -r backend/requirements.txt
  echo "$REQ_HASH" > .req_hash
  log "Dependencies installed."
fi

# Backend process: (re)start when it is down or the code changed.
if healthy && [ "$(cat .running_hash 2>/dev/null)" = "$CODE_HASH" ]; then
  log "Backend already running with the current code."
  exit 0
fi
if pgrep -f "uvicorn backend.main:app" >/dev/null 2>&1; then
  log "Restarting backend (code changed) ..."
  pkill -f "uvicorn backend.main:app" || true
  for _ in $(seq 1 20); do pgrep -f "uvicorn backend.main:app" >/dev/null || break; sleep 0.5; done
fi
log "Starting backend on the VM ..."
mkdir -p data/scene-cache
CUDA_VISIBLE_DEVICES=0 SIONNA_RT_STUDIO_DATA_DIR="$REMOTE_DIR/data" SRTS_SCENE_CACHE_DIR="$REMOTE_DIR/data/scene-cache" \
  setsid nohup .venv/bin/python -m uvicorn backend.main:app \
    --host 127.0.0.1 --port "$PORT" > backend.log 2>&1 < /dev/null &
disown || true
echo "$CODE_HASH" > .running_hash

for _ in $(seq 1 180); do
  healthy && { log "Backend is up."; exit 0; }
  if ! pgrep -f "uvicorn backend.main:app" >/dev/null; then
    log "✗ Backend exited during startup. Last log lines:"; tail -n 30 backend.log; exit 1
  fi
  sleep 1
done
log "✗ Backend did not become healthy within 180 s. Last log lines:"; tail -n 30 backend.log
exit 1
REMOTE
}

# ── Local helpers ───────────────────────────────────────────────────────────
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

pick_local_backend_port() {
  local p
  for p in $(seq 8000 8019); do
    port_busy "$p" || { echo "$p"; return; }
  done
  die "No free local port in 8000-8019 for the tunnel."
}

ensure_frontend_deps() {
  if [ -x ".node/bin/node" ]; then export PATH="$ROOT/.node/bin:$PATH"; fi
  command -v npm >/dev/null || die "Node.js/npm not found. Install Node 20+ or run ./setup.sh once."
  local major; major="$(node -v | sed -n 's/^v\([0-9]*\).*/\1/p')"
  [ "${major:-0}" -ge 20 ] || die "Node $(node -v) is too old; Node 20+ is required (./setup.sh can install one into ./.node)."
  [ -d node_modules/vite ] && return
  say "Installing frontend dependencies (one time) ..."
  npm install
  # Same tailwind native-binding workaround as setup.sh.
  local oxide plat native
  oxide="$(node -p "require('./node_modules/@tailwindcss/oxide/package.json').version" 2>/dev/null || true)"
  plat="$(node -p 'process.platform + "-" + process.arch')"
  case "$plat" in
    linux-x64)    native="@tailwindcss/oxide-linux-x64-gnu" ;;
    linux-arm64)  native="@tailwindcss/oxide-linux-arm64-gnu" ;;
    darwin-arm64) native="@tailwindcss/oxide-darwin-arm64" ;;
    darwin-x64)   native="@tailwindcss/oxide-darwin-x64" ;;
    *)            native="" ;;
  esac
  if [ -n "$oxide" ] && [ -n "$native" ]; then npm install --no-save "${native}@${oxide}" || true; fi
}

TUNNEL_LOOP_PID=""
SYNC_LOOP_PID=""
VITE_PID=""
DATA_SYNC_READY=0
TUNNEL_PIDFILE="$RUN_DIR/tunnel-$SESSION.pid"

ensure_session() {
  if session_exists; then
    say "Using Colab session '$SESSION'."
  else
    say "Allocating a Colab $GPU runtime (session '$SESSION') ..."
    "$COLAB_BIN" new --gpu "$GPU" -s "$SESSION"
  fi
}

start_master() {
  # The one SSH connection: carries the tunnel and multiplexes all commands.
  ssh "${SSH_BASE[@]}" -M -o ControlPersist=no -o ExitOnForwardFailure=yes -N \
      -L "127.0.0.1:$LOCAL_PORT:127.0.0.1:$REMOTE_PORT" colab-vm &
  echo $! > "$TUNNEL_PIDFILE"
  local i
  for i in $(seq 1 60); do
    master_alive && return 0
    kill -0 "$(cat "$TUNNEL_PIDFILE")" 2>/dev/null || return 1
    sleep 0.5
  done
  return 1
}

tunnel_loop() {
  # Colab's runtime token is ~1 h and an open SSH connection is not refreshed,
  # so the connection can drop. Reconnect, and redeploy if the VM was recycled.
  while true; do
    # The master may have been started by the parent shell, so poll, not wait.
    while kill -0 "$(cat "$TUNNEL_PIDFILE" 2>/dev/null)" 2>/dev/null; do sleep 2; done
    say "Tunnel dropped — reconnecting ..."
    sleep 3
    ensure_session || { warn "Could not get a Colab runtime; retrying in 15 s."; sleep 15; continue; }
    start_master || { warn "SSH reconnect failed; retrying in 10 s."; sleep 10; continue; }
    deploy_backend || warn "Redeploy failed."
  done
}

sync_loop() {
  # Periodic copy of the VM's data to this machine, so a VM that Colab
  # reclaims (or a crash here) loses at most SYNC_INTERVAL seconds of work.
  while true; do
    sleep "$SYNC_INTERVAL"
    pull_data >/dev/null 2>&1 || true
  done
}

kill_tree() {   # kill_tree <pid> — the process and all its descendants
  [ -n "${1:-}" ] || return 0
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$child"; done
  kill "$1" 2>/dev/null || true
}

# ── Managed browser ──────────────────────────────────────────────────────────
BROWSER_PROFILE="${SRTS_BROWSER_PROFILE:-$HOME/.local/share/sionna-rt-studio/browser-profile}"
BROWSER_PID=""

find_browser() {
  local candidate
  for candidate in "${SRTS_BROWSER:-}" brave-browser brave google-chrome google-chrome-stable chromium chromium-browser; do
    [ -n "$candidate" ] && command -v "$candidate" >/dev/null 2>&1 && { command -v "$candidate"; return 0; }
  done
  return 1
}

# The autosave lives in the browser profile's IndexedDB. The first time the
# dedicated profile is used, copy this app's IndexedDB from the user's normal
# Brave/Chrome/Chromium profile so the saved project carries over. Read-only on
# the source; skipped while that browser is running (its database may be mid-write).
migrate_browser_storage() {
  local origin="http_localhost_${FRONTEND_PORT}"
  local target="$BROWSER_PROFILE/Default/IndexedDB"
  [ -e "$target/${origin}.indexeddb.leveldb" ] && return 0
  local src_profile="" name
  for name in "BraveSoftware/Brave-Browser" "google-chrome" "chromium"; do
    if [ -d "$HOME/.config/$name/Default/IndexedDB/${origin}.indexeddb.leveldb" ]; then
      src_profile="$HOME/.config/$name/Default"; break
    fi
  done
  [ -n "$src_profile" ] || return 0
  if pgrep -u "$(id -u)" -x brave >/dev/null 2>&1 || pgrep -u "$(id -u)" -x chrome >/dev/null 2>&1 || pgrep -u "$(id -u)" -x chromium >/dev/null 2>&1; then
    warn "Your normal browser is running, so the saved project was not copied into the dedicated window."
    warn "Close it and restart the studio, or use Export → Export Project / Import Project."
    return 0
  fi
  mkdir -p "$target"
  cp -a "$src_profile/IndexedDB/${origin}.indexeddb.leveldb" "$target/" 2>/dev/null || return 0
  [ -d "$src_profile/IndexedDB/${origin}.indexeddb.blob" ] && cp -a "$src_profile/IndexedDB/${origin}.indexeddb.blob" "$target/" 2>/dev/null
  say "Copied the saved project from your normal browser profile (one time)."
}

open_app_browser() {
  local url="$1" bin
  if [ "$SYSTEM_BROWSER" -eq 0 ] && bin="$(find_browser)"; then
    mkdir -p "$BROWSER_PROFILE"
    migrate_browser_storage
    # setsid: own session/process group, so Ctrl+C in this terminal does not
    # hit it directly and the whole browser tree can be closed as one group.
    # --disable-background-mode: the instance exits when its window closes.
    setsid "$bin" --user-data-dir="$BROWSER_PROFILE" --no-first-run --no-default-browser-check \
      --disable-background-mode --password-store=basic --class=SionnaRTStudio --new-window "$url" \
      >/dev/null 2>&1 < /dev/null &
    BROWSER_PID=$!
    say "Opened a dedicated browser window ($(basename "$bin")); it closes with the studio."
  else
    (xdg-open "$url" >/dev/null 2>&1 || open "$url" >/dev/null 2>&1 || true) &
    [ "$SYSTEM_BROWSER" -eq 1 ] || warn "No Brave/Chrome/Chromium found; opened your default browser, which the studio cannot close."
  fi
}

browser_processes() {
  # Every Chromium helper process carries the profile path on its command line.
  pgrep -u "$(id -u)" -f -- "--user-data-dir=$BROWSER_PROFILE" 2>/dev/null || true
}

close_app_browser() {
  [ -n "$BROWSER_PID" ] || return 0
  # Graceful first (SIGTERM lets the browser flush IndexedDB), then force.
  kill -TERM -- "-$BROWSER_PID" 2>/dev/null
  local pids; pids="$(browser_processes)"; [ -n "$pids" ] && kill -TERM $pids 2>/dev/null
  local i
  for i in $(seq 1 40); do   # up to 10 s
    if ! kill -0 "$BROWSER_PID" 2>/dev/null && [ -z "$(browser_processes)" ]; then break; fi
    sleep 0.25
  done
  pids="$(browser_processes)"
  if [ -n "$pids" ] || kill -0 "$BROWSER_PID" 2>/dev/null; then
    kill -KILL -- "-$BROWSER_PID" 2>/dev/null
    [ -n "$pids" ] && kill -KILL $pids 2>/dev/null
  fi
  BROWSER_PID=""
}

cleanup() {
  trap - EXIT INT TERM HUP
  # The terminal may already be gone (window closed): never let a failed
  # write or command abort the shutdown, and keep going after SIGPIPE.
  set +e
  trap '' PIPE
  echo
  close_app_browser
  kill_tree "$VITE_PID"
  kill_tree "$TUNNEL_LOOP_PID"
  kill_tree "$SYNC_LOOP_PID"
  if [ "$DATA_SYNC_READY" -eq 1 ]; then
    say "Saving data to $LOCAL_DATA_DIR ..."
    if pull_data; then say "Data saved."; else warn "Final data copy failed; the last periodic copy is kept."; fi
  fi
  [ -f "$TUNNEL_PIDFILE" ] && kill "$(cat "$TUNNEL_PIDFILE")" 2>/dev/null || true
  rm -f "$TUNNEL_PIDFILE"
  ssh "${SSH_CMD[@]}" -O exit colab-vm 2>/dev/null || true
  if [ "$KEEP" -eq 1 ]; then
    say "Colab VM '$SESSION' left running (--keep). Stop it later:  ./studio.sh --colab --stop"
  else
    say "Stopping Colab VM '$SESSION' ..."
    "$COLAB_BIN" stop -s "$SESSION" >/dev/null 2>&1 || warn "colab stop failed — check:  colab sessions"
  fi
}

# ── Main ────────────────────────────────────────────────────────────────────
ensure_frontend_deps
port_busy "$FRONTEND_PORT" && die "Port $FRONTEND_PORT is already in use (another dev server?). Set SRTS_FRONTEND_PORT to use another."

trap cleanup EXIT INT TERM HUP

ensure_session

LOCAL_PORT="$(pick_local_backend_port)"
say "Connecting  localhost:$LOCAL_PORT  →  Colab:$REMOTE_PORT ..."
master_alive && ssh "${SSH_CMD[@]}" -O exit colab-vm >/dev/null 2>&1 || true   # stale master
start_master || die "SSH connection to the Colab VM failed (is another 'colab ssh' open on it?)."

GPU_NAME="$(rsh "nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -n1" || true)"
say "VM GPU: ${GPU_NAME:-none}"

deploy_backend
DATA_SYNC_READY=1

tunnel_loop &
TUNNEL_LOOP_PID=$!
sync_loop &
SYNC_LOOP_PID=$!

HEALTH=""
for _ in $(seq 1 60); do
  HEALTH="$(curl -sf -m 3 "http://127.0.0.1:$LOCAL_PORT/api/health" 2>/dev/null || true)"
  [ -n "$HEALTH" ] && break
  sleep 1
done
[ -n "$HEALTH" ] || die "Tunnel did not come up. Check:  ./studio.sh --colab --logs"
VARIANT="$(printf '%s' "$HEALTH" | sed -n 's/.*"variant":"\([^"]*\)".*/\1/p')"
case "$VARIANT" in
  cuda*) say "Ray tracing on Colab GPU ✓  (variant $VARIANT)" ;;
  *)     warn "Backend is running WITHOUT a GPU (variant ${VARIANT:-unknown}) — expect slow solves." ;;
esac

# Frontend: local Vite, /api proxied to the tunnel. Bind to 127.0.0.1 only —
# the Colab backend has no authentication, so don't expose it on the LAN.
URL="http://localhost:$FRONTEND_PORT"
SRTS_BACKEND_PORT="$LOCAL_PORT" node node_modules/vite/bin/vite.js --port "$FRONTEND_PORT" --host 127.0.0.1 --strictPort &
VITE_PID=$!

for _ in $(seq 1 60); do
  curl -sf -m 2 -o /dev/null "$URL" && break
  kill -0 "$VITE_PID" 2>/dev/null || die "Vite exited during startup."
  sleep 0.5
done

echo
say "SionnaRTStudio is ready:  $URL"
say "Data is kept in:  $LOCAL_DATA_DIR  (synced every ${SYNC_INTERVAL}s and on exit)"
say "Remote backend log:  ./studio.sh --colab --logs     Stop: Ctrl+C"
echo
if [ "$OPEN_BROWSER" -eq 1 ]; then
  open_app_browser "$URL"
fi

wait "$VITE_PID"
