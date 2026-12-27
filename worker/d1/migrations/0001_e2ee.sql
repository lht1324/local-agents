-- E2EE 도입 마이그레이션. 기존 D1 레지스트리에 1회 적용한다.
-- 적용 예:
--   npx wrangler d1 execute local-agents-dev-registry --remote --file worker/d1/migrations/0001_e2ee.sql
-- 기존 Standard 공유 행은 encryption_mode='standard'로 유지된다.

ALTER TABLE session_share ADD COLUMN encryption_mode TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE session_share ADD COLUMN share_id TEXT;
ALTER TABLE session_share ADD COLUMN crypto_version INTEGER;
ALTER TABLE session_share ADD COLUMN share_epoch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE session_share ADD COLUMN key_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE session_share ADD COLUMN rotation_state TEXT;
ALTER TABLE session_share ADD COLUMN updated_at INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS session_share_share_id_idx
    ON session_share(share_id) WHERE share_id IS NOT NULL;

ALTER TABLE device_cursor ADD COLUMN share_id TEXT;

CREATE TABLE IF NOT EXISTS device_crypto_keys (
    device_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    enc_pub TEXT NOT NULL,
    sign_pub TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    approved_at INTEGER,
    revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS device_crypto_keys_user_idx ON device_crypto_keys(user_id, status);

CREATE TABLE IF NOT EXISTS device_rosters (
    user_id TEXT NOT NULL,
    roster_version INTEGER NOT NULL,
    prev_hash TEXT,
    document TEXT NOT NULL,
    document_hash TEXT NOT NULL,
    signer_type TEXT NOT NULL,
    signer_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, roster_version)
);

CREATE TABLE IF NOT EXISTS device_link_requests (
    request_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    new_device_id TEXT NOT NULL,
    enc_pub TEXT NOT NULL,
    sign_pub TEXT NOT NULL,
    ephemeral_pub TEXT NOT NULL,
    nonce TEXT NOT NULL,
    base_roster_version INTEGER NOT NULL,
    signed_request TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER,
    resolved_by_device_id TEXT
);
CREATE INDEX IF NOT EXISTS device_link_requests_user_status_idx
    ON device_link_requests(user_id, status, expires_at);

CREATE TABLE IF NOT EXISTS recovery_keys (
    recovery_key_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    enc_pub TEXT NOT NULL,
    sign_pub TEXT NOT NULL,
    kdf_params TEXT NOT NULL,
    salt TEXT NOT NULL,
    wrap_nonce TEXT NOT NULL,
    wrap_ciphertext TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    retired_at INTEGER
);
CREATE INDEX IF NOT EXISTS recovery_keys_user_status_idx ON recovery_keys(user_id, status);

CREATE TABLE IF NOT EXISTS session_epochs (
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    share_id TEXT NOT NULL,
    share_epoch INTEGER NOT NULL,
    key_version INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'staging',
    base_epoch INTEGER,
    manifest_hash TEXT,
    signed_document TEXT,
    created_at INTEGER NOT NULL,
    activated_at INTEGER,
    PRIMARY KEY (session_id, share_id, share_epoch)
);
CREATE INDEX IF NOT EXISTS session_epochs_session_idx
    ON session_epochs(user_id, session_id, share_id, status);

CREATE TABLE IF NOT EXISTS session_key_envelopes (
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    share_id TEXT NOT NULL,
    share_epoch INTEGER NOT NULL,
    key_version INTEGER NOT NULL,
    recipient_type TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    envelope TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, share_id, share_epoch, key_version, recipient_type, recipient_id)
);
CREATE INDEX IF NOT EXISTS session_key_envelopes_user_idx
    ON session_key_envelopes(user_id, session_id, share_id, share_epoch, key_version);
