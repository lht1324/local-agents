#!/usr/bin/env bash
# 잘못 link된 로컬 세션 사본을 지우고, 배포된 Dev Worker에서 다시 받는다.
#
# 실행 위치: 대상 PC (Mac 등). Linux 원본에서 실행하면 지금 대화가 삭제된다.
# 사용:
#   bash scripts/recover-linked-session.sh
#   FORCE=1 bash scripts/recover-linked-session.sh
#   LINK_DIR="$HOME/Projects/local-agents" FORCE=1 bash scripts/recover-linked-session.sh
#   DRY_RUN=1 bash scripts/recover-linked-session.sh
set -euo pipefail

SESSION_ID="${SESSION_ID:-ses_f1d304666ffe27a5UNE3oESZzI}"

if [ -n "${OPENCODE_DB:-}" ] && [ -f "${OPENCODE_DB}" ]; then
    DB="${OPENCODE_DB}"
elif [ -f "$HOME/.local/share/opencode/opencode.db" ]; then
    DB="$HOME/.local/share/opencode/opencode.db"
elif [ -f "$HOME/Library/Application Support/opencode/opencode.db" ]; then
    DB="$HOME/Library/Application Support/opencode/opencode.db"
else
    echo "OpenCode DB를 찾지 못했습니다. OPENCODE_DB로 경로를 지정하세요." >&2
    exit 1
fi

if ! command -v sqlite3 >/dev/null 2>&1; then
    echo "sqlite3가 필요합니다." >&2
    exit 1
fi

has_table() {
    [ "$(sqlite3 "$DB" "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='$1';")" = "1" ]
}

HOST_NAME="$(uname -n 2>/dev/null || hostname 2>/dev/null || echo unknown)"
echo "host     : $HOST_NAME"
echo "platform : $(uname -s)"
echo "db       : $DB"
echo "session  : $SESSION_ID"
echo

if ! has_table session_message; then
    echo "이 DB에는 session_message 테이블이 없습니다 (v1 전용 DB일 수 있음)." >&2
    exit 1
fi

echo "=== before ==="
sqlite3 -header -column "$DB" "SELECT
    (SELECT count(*) FROM session WHERE id='$SESSION_ID') AS session_rows,
    (SELECT count(*) FROM session_v2 WHERE id='$SESSION_ID') AS session_v2_rows,
    (SELECT count(*) FROM session_message WHERE session_id='$SESSION_ID') AS messages,
    (SELECT count(*) FROM session_part WHERE session_id='$SESSION_ID') AS parts,
    (SELECT coalesce(max(seq), 0) FROM session_message WHERE session_id='$SESSION_ID') AS max_seq;"
echo
echo "compaction:"
sqlite3 -header -column "$DB" "SELECT id, seq, time_created
    FROM session_message
    WHERE session_id='$SESSION_ID' AND type='compaction'
    ORDER BY seq DESC LIMIT 3;"
echo

SQL="BEGIN;
DELETE FROM session_part WHERE session_id='$SESSION_ID';
DELETE FROM session_message WHERE session_id='$SESSION_ID';"
if has_table session_v2; then
    SQL="$SQL
DELETE FROM session_v2 WHERE id='$SESSION_ID';"
fi
if has_table session; then
    SQL="$SQL
DELETE FROM session WHERE id='$SESSION_ID';"
fi
if has_table part; then
    SQL="$SQL
DELETE FROM part WHERE session_id='$SESSION_ID';"
fi
if has_table message; then
    SQL="$SQL
DELETE FROM message WHERE session_id='$SESSION_ID';"
fi
SQL="$SQL
COMMIT;"

if [ "${DRY_RUN:-0}" = "1" ]; then
    echo "=== SQL (dry-run, 실행 안 함) ==="
    echo "$SQL"
    exit 0
fi

if [ "$HOST_NAME" = "jaeho-desktop" ]; then
    echo "⚠️  이 호스트는 Linux 원본(jaeho-desktop)입니다. 지금 대화가 삭제될 수 있습니다."
    echo "   대상 PC에서 실행하는 것이 맞는지 다시 확인하세요."
    echo
fi

if [ "${FORCE:-0}" != "1" ]; then
    echo "이 작업은 대상 PC의 로컬 세션 사본을 삭제하고 원격 Dev Worker에서 다시 받습니다."
    echo "Linux 원본에서 실행하면 지금 대화가 삭제됩니다. 대상 PC에서만 실행하세요."
    echo "OpenCode에서 해당 세션을 닫고, 가능하면 localagents-dev 서비스를 잠시 중지하세요."
    read -r -p "계속하려면 yes 입력: " answer
    [ "$answer" = "yes" ] || { echo "취소"; exit 1; }
fi

echo "=== delete ==="
sqlite3 "$DB" "$SQL"

echo "=== after ==="
sqlite3 -header -column "$DB" "SELECT
    (SELECT count(*) FROM session_message WHERE session_id='$SESSION_ID') AS messages,
    (SELECT count(*) FROM session_part WHERE session_id='$SESSION_ID') AS parts;"
echo

LINK_BIN="${LINK_BIN:-}"
if [ -z "$LINK_BIN" ]; then
    if command -v localagents-dev >/dev/null 2>&1; then
        LINK_BIN="localagents-dev"
    elif [ -x "$HOME/.local/bin/localagents-dev" ]; then
        LINK_BIN="$HOME/.local/bin/localagents-dev"
    fi
fi

if [ -z "$LINK_BIN" ]; then
    echo "localagents-dev를 찾지 못했습니다. 삭제만 완료했으니 직접 link를 실행하세요." >&2
    exit 1
fi

echo "=== link ($LINK_BIN) ==="
echo "폴더 선택이 나오면 원래 프로젝트 폴더를 고르세요."
if [ -n "${LINK_DIR:-}" ]; then
    "$LINK_BIN" link --dir "$LINK_DIR"
else
    "$LINK_BIN" link
fi
