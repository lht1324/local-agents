import { Hono } from "hono";
import { checkBillingGate } from "../../../lib/billing";
import { d1All, d1First, d1Run } from "../../../lib/d1/client";
import type { AppEnv } from "../../../lib/env";
import type { DeviceVariables } from "../../middleware/device";
import { getBaseResponse } from "../../utils/getBaseResponse";

const daemonCommands = new Hono<{ Bindings: AppEnv; Variables: DeviceVariables }>();

// 밀린 명령 수. 읽기 전용, 부작용 없음 (status용).
daemonCommands.get("/pending", async (c) => {
    const deviceId = c.get("deviceId");
    const row = await d1First<{ n: number }>(
        `SELECT COUNT(*) AS n FROM commands WHERE device_id = ? AND status = 'pending'`,
        deviceId,
    );
    return getBaseResponse({ success: true, status: 200, data: { pending: Number(row?.n ?? 0) } });
});

// 가장 오래된 1건을 원자적으로 claim해서 넘긴다.
// UPDATE ... RETURNING 한 문장이라 두 폴링이 동시에 와도 같은 행을 두 번 주지 않는다.
daemonCommands.get("/next", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const gate = await checkBillingGate(userId);
    if (!gate.allowed) {
        return getBaseResponse({ success: false, status: 403, error: "trial_ended" });
    }
    const now = Date.now();
    const claimed = await d1All<{ id: string; type: string; payload: string }>(
        `UPDATE commands SET status = 'delivered', delivered_at = ?
         WHERE id = (
            SELECT id FROM commands
            WHERE device_id = ? AND status = 'pending' AND expires_at > ?
            ORDER BY created_at ASC
            LIMIT 1
         ) AND status = 'pending'
         RETURNING id, type, payload`,
        now,
        deviceId,
        now,
    );
    if (claimed.length === 0) {
        return new Response(null, { status: 204 });
    }
    return getBaseResponse({ success: true, status: 200, data: claimed[0] });
});

// 실행 결과 보고. 본인 기기 명령만 갱신한다.
daemonCommands.post("/:id/result", async (c) => {
    const deviceId = c.get("deviceId");
    const id = c.req.param("id");
    let body: { ok?: unknown; data?: unknown; error?: unknown };
    try {
        body = (await c.req.json()) as { ok?: unknown; data?: unknown; error?: unknown };
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const result = JSON.stringify({
        ok: body.ok === true,
        ...(typeof body.data === "string" ? { data: body.data } : {}),
        ...(typeof body.error === "string" ? { error: body.error } : {}),
    });
    await d1Run(
        `UPDATE commands SET status = 'done', done_at = ?, result = ?
         WHERE id = ? AND device_id = ?`,
        Date.now(),
        result,
        id,
        deviceId,
    );
    return getBaseResponse({ success: true, status: 200 });
});

export default daemonCommands;
