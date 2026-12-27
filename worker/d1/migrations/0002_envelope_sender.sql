-- 봉투 AAD의 발신 기기 ID를 저장한다. 복구/새 기기에서 봉투를 열 때 필요하다.
ALTER TABLE session_key_envelopes ADD COLUMN sender_device_id TEXT;
