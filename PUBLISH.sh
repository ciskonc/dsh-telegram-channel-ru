#!/usr/bin/env bash
# 把当前分支与标签推送到自己的 GitHub 仓库。
#
#   ./PUBLISH.sh                 # 推送当前分支 + 标签到 origin
#   ./PUBLISH.sh --dry-run       # 只显示将要推送什么，不实际推送
#
# 令牌取自 DSH 凭据库（~/.dsh/.credentials.yaml）的 refs.GITHUB_TOKEN，读入脚本
# 变量 DSH_PUSH_TOKEN（提取 / askpass 读取 / git 命令环境导出三处同名）。
# 需要对该仓库有写权限的令牌：fine-grained 令牌需 Contents: read/write，
# 经典令牌需 repo scope。令牌经 GIT_ASKPASS 交给 git，不会残留在 .git/config、
# shell 历史、命令行或 set -x 回显里。
#
# 说明：npm 包不由此脚本发布——推标签 v* 会触发
# .github/workflows/publish.yml，用 OIDC Trusted Publishing 发布（无需 npm token）。
# 若需本地直发 npm，用 ./PUBLISH-npm.sh。
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_DIR"

REMOTE="${REMOTE:-origin}"
URL="$(git remote get-url "$REMOTE")"
echo "репозиторий: $URL"
echo "ветка:       $(git rev-parse --abbrev-ref HEAD)"
echo "коммиты:"
git log --oneline -3 | sed 's/^/  /'
echo "теги:        $(git tag -l | tr '\n' ' ')"

if [ "${1:-}" = "--dry-run" ]; then
  echo "(dry-run) git push --dry-run $REMOTE HEAD --tags"
  GIT_TERMINAL_PROMPT=0 git push --dry-run "$REMOTE" HEAD --tags || true
  exit 0
fi

DSH_PUSH_TOKEN="$(python3 - <<'PY'
import yaml, pathlib
p = pathlib.Path.home() / '.dsh' / '.credentials.yaml'
refs = (yaml.safe_load(p.read_text()) or {}).get('refs') or {}
print(refs.get('GITHUB_TOKEN') or '')
PY
)"
if [ -z "$DSH_PUSH_TOKEN" ]; then
  echo "нет GITHUB_TOKEN в ~/.dsh/.credentials.yaml" >&2
  exit 1
fi

ASKPASS="$(mktemp /tmp/git-askpass-XXXXXX.sh)"
chmod 700 "$ASKPASS"
cleanup() { rm -f "$ASKPASS"; }
trap cleanup EXIT

# Имя пользователя уходит в URL без секрета, пароль отдаёт askpass.
cat >"$ASKPASS" <<'SH'
#!/bin/sh
case "$1" in
  *Username*) echo "x-access-token" ;;
  *Password*) printf '%s\n' "$DSH_PUSH_TOKEN" ;;
esac
SH

git remote set-url "$REMOTE" "$(echo "$URL" | sed 's#https://[^@/]*@#https://#')"

# 令牌仅经环境变量传给 git/askpass 子进程（不进 argv、不写日志）；执行前临时关闭
# xtrace，避免 set -x / bash -x 把令牌值回显到 stderr。
_xtrace_was_on=0
case "$-" in *x*) _xtrace_was_on=1; set +x ;; esac
DSH_PUSH_TOKEN="$DSH_PUSH_TOKEN" GIT_ASKPASS="$ASKPASS" GIT_TERMINAL_PROMPT=0 \
  git push "$REMOTE" HEAD --tags
if [ "$_xtrace_was_on" = 1 ]; then set -x; fi

echo "готово: $(git remote get-url "$REMOTE")"
