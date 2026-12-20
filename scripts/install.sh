#!/usr/bin/env bash
# dsh-telegram-channel-zh manager (install / start / stop / status)
# curl -fsSL https://raw.githubusercontent.com/ciskonc/dsh-telegram-channel-ru/main/scripts/install.sh | bash
set -euo pipefail

PROFILE_NAME="${DSH_PROFILE:-web}"
SOURCE="${DSH_TELEGRAM_SOURCE:-github:ciskonc/dsh-telegram-channel-ru}"
TOKEN="${DSH_TELEGRAM_TOKEN:-}"
USER_ID="${DSH_TELEGRAM_ALLOWED_USER_IDS:-}"
PORT="${DSH_WEB_PORT:-3080}"
LOCAL=0
NO_PERSIST=0
ACTION="menu"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --token) TOKEN="${2:-}"; shift 2 ;;
    --user-id) USER_ID="${2:-}"; shift 2 ;;
    --profile) PROFILE_NAME="${2:-}"; shift 2 ;;
    --source) SOURCE="${2:-}"; shift 2 ;;
    --port) PORT="${2:-}"; shift 2 ;;
    --local) LOCAL=1; shift ;;
    --no-persist) NO_PERSIST=1; shift ;;
    menu|install|start|stop|status) ACTION="$1"; shift ;;
    -h|--help)
      cat <<EOF
Usage: install.sh [menu|install|start|stop|status] [--token T] [--user-id ID]
EOF
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done
need_dsh() {
  command -v dsh >/dev/null 2>&1 || { echo "dsh not found in PATH" >&2; exit 1; }
}

profile_dir() {
  local home="${DSH_HOME:-$HOME/.dsh}"
  local dir="$home/profiles/$PROFILE_NAME"
  [[ -d "$dir" ]] || { echo "Profile dir missing: $dir (run dsh web once first)" >&2; exit 1; }
  echo "$dir"
}

persist_env() {
  local name="$1" value="$2"
  local line="export ${name}=$(printf %q "$value")"
  for f in "$HOME/.bashrc" "$HOME/.zshrc"; do
    [[ -f "$f" ]] || continue
    if grep -q "^export ${name}=" "$f" 2>/dev/null; then
      tmp="$(mktemp)"
      grep -v "^export ${name}=" "$f" >"$tmp" || true
      echo "$line" >>"$tmp"
      mv "$tmp" "$f"
    else
      echo "$line" >>"$f"
    fi
  done
}

# ---- 凭据与运行目录（§7 部署前加固）----
# token 不再写 shell profile 明文：存用户私有 0600 凭据文件（仅当前用户可读写）。
cred_dir() { echo "${DSH_HOME:-$HOME/.dsh}/credentials"; }
cred_file() { echo "$(cred_dir)/telegram-token.env"; }

persist_token() {
  local value="$1" dir file tmp
  dir="$(cred_dir)"; file="$(cred_file)"
  ( umask 077; mkdir -p "$dir" )
  chmod 700 "$dir" 2>/dev/null || true
  if [[ -L "$file" ]]; then echo "refusing to write symlink: $file" >&2; return 1; fi
  tmp="$(mktemp "$dir/telegram-token.env.XXXXXX")"
  ( umask 077; printf 'DSH_TELEGRAM_TOKEN=%s\n' "$value" >"$tmp" )
  chmod 600 "$tmp"
  mv "$tmp" "$file"
}

load_token() {
  [[ -n "${DSH_TELEGRAM_TOKEN:-}" ]] && return 0
  local file v
  file="$(cred_file)"
  [[ -f "$file" && ! -L "$file" ]] || return 1
  v="$(sed -n 's/^DSH_TELEGRAM_TOKEN=//p' "$file" | tail -n1)"
  [[ -n "$v" ]] || return 1
  export DSH_TELEGRAM_TOKEN="$v"
}

# 用户私有运行目录（pid/日志），替代固定 /tmp 路径
run_dir() {
  local d="${XDG_RUNTIME_DIR:-$HOME/.dsh/run}"
  ( umask 077; mkdir -p "$d" )
  chmod 700 "$d" 2>/dev/null || true
  echo "$d"
}

# 校验 pid 确为 dsh web 进程（停止前调用，防误杀其他进程）
pid_is_dsh_web() {
  local pid="${1:-}" cmd
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  cmd="$(ps -p "$pid" -o args= 2>/dev/null || true)"
  [[ -n "$cmd" ]] || return 1
  case "$cmd" in
    *bin.js*web*) return 0 ;;
  esac
  if [[ "$cmd" =~ (^|/)dsh(\.exe)?[[:space:]]+web([[:space:]]|$) ]]; then
    return 0
  fi
  return 1
}

# pnpm 10+/11: package-name alone does NOT approve git/tarball installs.
ensure_allow_builds() {
  local ws="$1/pnpm-workspace.yaml"
  if [[ ! -f "$ws" ]]; then
    cat >"$ws" <<'EOF'
packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false

allowBuilds:
  dsh-telegram-channel-zh: true
  'dsh-telegram-channel-zh@git+https://github.com/ciskonc/dsh-telegram-channel-ru.git': true
EOF
    echo "Created $ws (allowBuilds)"
    return
  fi

  # Drop pnpm auto-placeholders for this package.
  if grep -q 'dsh-telegram-channel-zh@https://codeload.github.com' "$ws" 2>/dev/null; then
    tmp="$(mktemp)"
    grep -v 'dsh-telegram-channel-zh@https://codeload.github.com.*set this to true or false' "$ws" >"$tmp" || true
    mv "$tmp" "$ws"
  fi

  local need_name=0 need_repo=0
  grep -qE '^[[:space:]]*dsh-telegram-channel-zh:[[:space:]]*true[[:space:]]*$' "$ws" || need_name=1
  grep -q 'dsh-telegram-channel-zh@git+https://github.com/ciskonc/dsh-telegram-channel-ru.git' "$ws" || need_repo=1
  if [[ "$need_name" -eq 0 && "$need_repo" -eq 0 ]]; then
    echo "allowBuilds already present (git repo + package name), skip"
    return
  fi

  local insert=""
  [[ "$need_name" -eq 1 ]] && insert+=$'  dsh-telegram-channel-zh: true\n'
  [[ "$need_repo" -eq 1 ]] && insert+=$'  '\''dsh-telegram-channel-zh@git+https://github.com/ciskonc/dsh-telegram-channel-ru.git'\'': true\n'

  if grep -q '^allowBuilds:' "$ws"; then
    tmp="$(mktemp)"
    awk -v insert="$insert" '
      BEGIN { done=0 }
      /^allowBuilds:/ {
        print
        printf "%s", insert
        done=1
        next
      }
      { print }
      END {
        if (!done) {
          print ""
          print "allowBuilds:"
          printf "%s", insert
        }
      }
    ' "$ws" >"$tmp" && mv "$tmp" "$ws"
    echo "Updated allowBuilds (git repo approval) -> $ws"
  else
    printf '\nallowBuilds:\n%s' "$insert" >>"$ws"
    echo "Appended allowBuilds -> $ws"
  fi
}

listen_pids() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnp 2>/dev/null | awk -v p=":$PORT" '$4 ~ p {print}' | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | sort -u
  fi
}

do_status() {
  load_token >/dev/null 2>&1 || true
  echo "==> status profile=$PROFILE_NAME port=$PORT"
  if [[ -n "${DSH_TELEGRAM_TOKEN:-}" ]]; then echo "Token: set (len=${#DSH_TELEGRAM_TOKEN})"; else echo "Token: missing"; fi
  if [[ -n "${DSH_TELEGRAM_ALLOWED_USER_IDS:-}" ]]; then echo "Allow: $DSH_TELEGRAM_ALLOWED_USER_IDS"; else echo "Allow: missing"; fi
  local pids
  pids="$(listen_pids | tr '\n' ' ')"
  if [[ -n "${pids// /}" ]]; then echo "dsh web: running PIDs $pids  http://127.0.0.1:$PORT"; else echo "dsh web: not listening"; fi
}

do_install() {
  need_dsh
  [[ -n "$TOKEN" ]] || read -r -p "Bot Token: " TOKEN
  [[ -n "$USER_ID" ]] || read -r -p "Telegram numeric User ID: " USER_ID
  USER_ID="$(echo "$USER_ID" | tr -d '[:space:]')"
  [[ "$USER_ID" =~ ^[0-9]+(,[0-9]+)*$ ]] || { echo "bad user id" >&2; exit 1; }
  export DSH_TELEGRAM_TOKEN="$TOKEN"
  export DSH_TELEGRAM_ALLOWED_USER_IDS="$USER_ID"
  if [[ "$NO_PERSIST" -eq 0 ]]; then
    persist_token "$TOKEN"
    persist_env DSH_TELEGRAM_ALLOWED_USER_IDS "$USER_ID"
  fi
  echo "note: bot token saved to $(cred_file) (0600, current user only). Recommended: set config.token in the DSH Web settings page (secret channel)."
  local dir
  dir="$(profile_dir)"
  ensure_allow_builds "$dir"
  if [[ "$LOCAL" -eq 1 ]]; then
    SOURCE="$(cd "$(dirname "$0")/.." && pwd)"
  fi
  echo "==> dsh plugin --profile $PROFILE_NAME add $SOURCE"
  dsh plugin --profile "$PROFILE_NAME" add "$SOURCE"
  echo "Install done. Use menu option 2 / ./install.sh start"
}

do_start() {
  need_dsh
  if [[ -n "$(listen_pids)" ]]; then
    echo "Already running on :$PORT"
    return 0
  fi
  load_token || echo "note: no stored DSH_TELEGRAM_TOKEN; set it via DSH Web settings or re-run install" >&2
  local rd log pidfile oldpid
  rd="$(run_dir)"
  log="$rd/dsh-web.log"
  pidfile="$rd/dsh-web.pid"
  echo "==> starting dsh web in background (log: $log)"
  if [[ -L "$pidfile" || -L "$log" ]]; then
    echo "refusing to use symlink (pidfile/log) in run dir" >&2
    return 1
  fi
  if [[ -e "$pidfile" ]]; then
    oldpid="$(cat "$pidfile" 2>/dev/null || true)"
    if [[ -n "$oldpid" ]] && pid_is_dsh_web "$oldpid"; then
      echo "dsh web already running (pid $oldpid)" >&2
      return 1
    fi
    rm -f "$pidfile"
  fi
  # umask 077 使 log/pidfile 仅当前用户可读写；pidfile 用 noclobber 防覆盖
  (
    umask 077
    nohup dsh web >"$log" 2>&1 &
    dsh_pid=$!
    { set -o noclobber; printf '%s\n' "$dsh_pid" >"$pidfile"; }
  )
  sleep 1
  do_status
}

do_stop() {
  echo "==> stop"
  local rd pidfile pids pid killed=0
  rd="$(run_dir)"
  pidfile="$rd/dsh-web.pid"
  pids="$(listen_pids)"
  if [[ -z "$pids" && -f "$pidfile" && ! -L "$pidfile" ]]; then
    pids="$(cat "$pidfile" 2>/dev/null || true)"
  fi
  if [[ -z "${pids// /}" ]]; then
    echo "Not running"
    if [[ -e "$pidfile" && ! -L "$pidfile" ]]; then rm -f "$pidfile"; fi
    return 0
  fi
  # 停止前逐个校验 pid 属于 dsh web 进程再 kill；无法确认只报告不杀
  for pid in $pids; do
    if pid_is_dsh_web "$pid"; then
      if kill "$pid" 2>/dev/null; then killed=1; fi
    else
      echo "skip pid $pid: not a confirmed dsh web process (not killing)" >&2
    fi
  done
  if [[ -e "$pidfile" && ! -L "$pidfile" ]]; then rm -f "$pidfile"; fi
  if [[ "$killed" -eq 1 ]]; then echo "Stopped"; else echo "Nothing killed (no confirmed dsh web process)"; fi
}

do_menu() {
  while true; do
    cat <<EOF

========================================
  dsh-telegram-channel-zh manager
========================================
  1) install / reinstall
  2) start dsh web
  3) stop dsh web
  4) status
  0) quit

EOF
    read -r -p "Choice: " c
    case "$c" in
      1) do_install ;;
      2) do_start ;;
      3) do_stop ;;
      4) do_status ;;
      0) echo Bye; exit 0 ;;
      *) echo "invalid" ;;
    esac
  done
}

case "$ACTION" in
  menu) do_menu ;;
  install) do_install ;;
  start) do_start ;;
  stop) do_stop ;;
  status) do_status ;;
  *) echo "Unknown action: $ACTION" >&2; exit 1 ;;
esac
