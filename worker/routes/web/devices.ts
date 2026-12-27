import { Hono } from "hono";
import { d1First, d1Run } from "../../../lib/d1/client";
import type { AppEnv } from "../../../lib/env";
import type { AuthVariables } from "../../middleware/auth";
import { getBaseResponse } from "../../utils/getBaseResponse";

const webDevices = new Hono<{ Bindings: AppEnv; Variables: AuthVariables }>();

// 웹에서 기기 해제. 세션 주인의 기기만 대상 (남의 기기 불가).
// 행을 지우지 않는다: 과거 세션의 출처와 명령 라우팅 정보를 보존해야 한다.
// 해제 = 토큰 revoke + unlinked_at 기록 + 목록에서 숨김.
// 그 기기에 남은 대기 명령·승인은 실행될 수 없으므로 만료시킨다.
webDevices.delete("/", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.req.query("deviceId");
    if (!deviceId) {
        return getBaseResponse({ success: false, status: 400, error: "deviceId required" });
    }
    const row = await d1First<{ id: string }>(
        `SELECT id FROM devices
         WHERE id = ? AND user_id = ? AND unlinked_at IS NULL
         LIMIT 1`,
        deviceId,
        userId,
    );
    if (!row) {
        return getBaseResponse({ success: false, status: 404, error: "device not found" });
    }
    const e2eeDevice = await d1First<{ n: number }>(
        `SELECT 1 AS n FROM device_crypto_keys
         WHERE user_id = ? AND device_id = ? AND status = 'active' AND revoked_at IS NULL
         LIMIT 1`,
        userId,
        deviceId,
    );
    if (e2eeDevice) {
        const privateShare = await d1First<{ n: number }>(
            `SELECT 1 AS n FROM session_share
             WHERE user_id = ? AND encryption_mode = 'private'
             LIMIT 1`,
            userId,
        );
        if (privateShare) {
            return getBaseResponse({
                success: false,
                status: 409,
                error: "private e2ee device must be removed with `localagents devices` on an approved PC",
            });
        }
    }
    const now = Date.now();
    await d1Run(
        `UPDATE device_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`,
        now,
        deviceId,
    );
    await d1Run(
        `UPDATE commands SET status = 'expired', done_at = ?, result = 'device unlinked'
         WHERE device_id = ? AND status IN ('pending', 'delivered')`,
        now,
        deviceId,
    );
    await d1Run(`DELETE FROM pending_approvals WHERE device_id = ? AND user_id = ?`, deviceId, userId);
    await d1Run(`DELETE FROM session_locations WHERE device_id = ?`, deviceId);
    await d1Run(`UPDATE devices SET unlinked_at = ? WHERE id = ? AND user_id = ?`, now, deviceId, userId);
    return getBaseResponse({ success: true, status: 200, data: { deviceId } });
});

export default webDevices;
