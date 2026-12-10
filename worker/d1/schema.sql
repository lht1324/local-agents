-- D1 레지스트리 스키마 (dev: local-agents-dev-registry)
-- 세션 본문(session_message/part/state)은 SessionRoom Durable Object의 SQLite에 있다.
-- 여기에는 횡단 조회(목록/공유/기기/구독/명령)만 둔다.
-- 시각은 모두 epoch milliseconds(INTEGER).

CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    label TEXT NOT NULL,
    platform TEXT,
    hostname TEXT,
    last_seen_at INTEGER,
    created_at INTEGER NOT NULL,
    unlinked_at INTEGER
);
CREATE INDEX IF NOT EXISTS devices_user_idx ON devices(user_id);

CREATE TABLE IF NOT EXISTS device_tokens (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at INTEGER,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS device_tokens_device_idx ON device_tokens(device_id);

CREATE TABLE IF NOT EXISTS subscriptions (
    user_id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL DEFAULT 'plan-1',
    sync_interval_sec INTEGER NOT NULL DEFAULT 1800,
    dodo_subscription_id TEXT,
    status TEXT,
    interval TEXT,
    current_period_end INTEGER,
    trial_ends_at INTEGER,
    cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

-- 세션 목록/헤더 레지스트리. 제목·마지막 활동·비용 등 횡단 표시용.
CREATE TABLE IF NOT EXISTS sessions_meta (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'opencode',
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'unknown',
    agent TEXT,
    model TEXT,
    cost REAL,
    last_input INTEGER,
    last_output INTEGER,
    last_reasoning INTEGER,
    last_cache_read INTEGER,
    last_cache_write INTEGER,
    msg_user INTEGER,
    msg_assistant INTEGER,
    session_created_at INTEGER,
    last_sync_at INTEGER,
    last_body_sync_at INTEGER,
    parent_id TEXT,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_meta_user_idx ON sessions_meta(user_id, updated_at);
CREATE INDEX IF NOT EXISTS sessions_meta_parent_idx ON sessions_meta(parent_id);

CREATE TABLE IF NOT EXISTS session_locations (
    tab_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (tab_id, device_id)
);

CREATE TABLE IF NOT EXISTS commands (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    tab_id TEXT,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    idempotency_key TEXT NOT NULL UNIQUE,
    expires_at INTEGER NOT NULL,
    delivered_at INTEGER,
    done_at INTEGER,
    result TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS commands_user_status_idx ON commands(user_id, status);
CREATE INDEX IF NOT EXISTS commands_device_status_idx ON commands(device_id, status);

CREATE TABLE IF NOT EXISTS pending_approvals (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    action TEXT NOT NULL,
    resources TEXT NOT NULL,
    message TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS pending_approvals_session_idx ON pending_approvals(session_id, status);

CREATE TABLE IF NOT EXISTS model_catalog (
    device_id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- 공유 세션과 연동 기기. 데몬의 /shares, /shared가 읽는다.
CREATE TABLE IF NOT EXISTS session_share (
    session_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS session_share_user_idx ON session_share(user_id);

CREATE TABLE IF NOT EXISTS session_link (
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    linked_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, session_id, device_id)
);
CREATE INDEX IF NOT EXISTS session_link_device_idx ON session_link(user_id, device_id);

-- 기기별 up/down 커서. 세션 본문은 DO에 있지만, 목록(/shared)이 커서를 함께 줘야 해서 여기 둔다.
CREATE TABLE IF NOT EXISTS device_cursor (
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    up_time_created INTEGER,
    up_message_id TEXT,
    down_time_created INTEGER,
    down_message_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, device_id, session_id)
);
