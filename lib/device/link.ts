import { createHash, randomUUID } from "node:crypto";
import { d1Run } from "../d1/client";

export interface LinkDeviceInput {
    userId: string;
    deviceId: string;
    label: string;
    platform: string | null;
    hostname: string | null;
}

// 기기 연결(재연결 포함). 같은 deviceId면 행을 갱신하고 새 토큰을 발급한다.
// 최초 승인과 재로그인 자동 연결이 같은 규칙을 쓰도록 한 곳에 둔다.
export async function linkDevice(input: LinkDeviceInput): Promise<string> {
    const now = Date.now();
    await d1Run(
        `INSERT INTO devices (id, user_id, label, platform, hostname, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
            user_id = excluded.user_id,
            label = excluded.label,
            platform = excluded.platform,
            hostname = excluded.hostname,
            last_seen_at = excluded.last_seen_at,
            unlinked_at = NULL`,
        input.deviceId,
        input.userId,
        input.label,
        input.platform,
        input.hostname,
        now,
        now,
    );
    const token = `loa_${randomUUID().replace(/-/g, "")}`;
    const tokenHash = createHash("sha256").update(token).digest("hex");
    await d1Run(
        `INSERT INTO device_tokens (id, device_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        randomUUID(),
        input.deviceId,
        tokenHash,
        now + 365 * 24 * 60 * 60 * 1000,
        now,
    );
    return token;
}
