import { createHash } from "node:crypto";
import { d1First } from "../d1/client";

export interface DeviceAuth {
    deviceId: string;
    userId: string;
}

function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

// Bearer 디바이스 토큰 검증. 통과하면 기기+주인 반환.
// 토큰/기기는 D1 레지스트리에 있다. 시각은 epoch milliseconds.
export async function verifyDeviceToken(request: Request): Promise<DeviceAuth | null> {
    const header = request.headers.get("authorization");
    if (!header || !header.startsWith("Bearer ")) {
        return null;
    }
    const token = header.slice("Bearer ".length).trim();
    if (token.length === 0) {
        return null;
    }
    const row = await d1First<{ deviceId: string; userId: string }>(
        `SELECT t.device_id AS deviceId, d.user_id AS userId
         FROM device_tokens t
         INNER JOIN devices d ON d.id = t.device_id
         WHERE t.token_hash = ?
           AND t.revoked_at IS NULL
           AND (t.expires_at IS NULL OR t.expires_at > ?)
         LIMIT 1`,
        hashToken(token),
        Date.now(),
    );
    if (!row) {
        return null;
    }
    return { deviceId: row.deviceId, userId: row.userId };
}
