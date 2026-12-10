import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { trialDaysLeft } from "../../../lib/billing";
import { d1First, d1Run } from "../../../lib/d1/client";
import { DEFAULT_PLAN_ID } from "../../../lib/plans";
import { getDb } from "../../../lib/neon/client";
import type { AppEnv } from "../../../lib/env";
import type { DeviceVariables } from "../../middleware/device";
import { getBaseResponse } from "../../utils/getBaseResponse";

// 데몬 기본 조회/해제. 모두 기기 토큰 인증.
// 계정 프로필(email)만 Neon Auth 거울 테이블을 읽고, 나머지는 D1 레지스트리다.
const basic = new Hono<{ Bindings: AppEnv; Variables: DeviceVariables }>();

// IN (...) 파라미터 100개 제한. 90개씩 끊는다.
const ID_CHUNK = 90;

basic.get("/whoami", async (c) => {
    const userId = c.get("userId");
    const users = await getDb().execute<{ email: string | null }>(
        sql`SELECT email FROM neon_auth."user" WHERE id = ${userId} LIMIT 1`,
    );
    const plan = await d1First<{ planId: string }>(
        `SELECT plan_id AS planId FROM subscriptions WHERE user_id = ? LIMIT 1`,
        userId,
    );
    return getBaseResponse({
        success: true,
        status: 200,
        data: { userId, email: users.rows[0]?.email ?? null, planId: plan?.planId ?? DEFAULT_PLAN_ID },
    });
});

basic.get("/billing/status", async (c) => {
    const userId = c.get("userId");
    const daysLeft = await trialDaysLeft(userId);
    const row = await d1First<{ cancelAtPeriodEnd: number; currentPeriodEnd: number | null }>(
        `SELECT cancel_at_period_end AS cancelAtPeriodEnd, current_period_end AS currentPeriodEnd
         FROM subscriptions WHERE user_id = ? LIMIT 1`,
        userId,
    );
    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            active: daysLeft === null,
            daysLeft,
            cancelAtPeriodEnd: row?.cancelAtPeriodEnd === 1,
            currentPeriodEnd: row?.currentPeriodEnd ? new Date(row.currentPeriodEnd).toISOString() : null,
        },
    });
});

basic.post("/device/revoke", async (c) => {
    const deviceId = c.get("deviceId");
    await d1Run(
        `UPDATE device_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`,
        Date.now(),
        deviceId,
    );
    return getBaseResponse({ success: true, status: 200, data: { deviceId } });
});

// 지금 이 기기가 미러링 중인 세션 집합. 목록의 live 표시가 이 값을 쓴다.
basic.post("/sessions/current", async (c) => {
    const userId = c.get("userId");
    let body: { sessionIds?: unknown };
    try {
        body = (await c.req.json()) as { sessionIds?: unknown };
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const ids = Array.isArray(body.sessionIds)
        ? body.sessionIds.filter((v): v is string => typeof v === "string" && v.length > 0)
        : [];
    if (ids.length === 0) {
        return getBaseResponse({ success: true, status: 200, data: { marked: 0 } });
    }
    const now = Date.now();
    for (let index = 0; index < ids.length; index += ID_CHUNK) {
        const chunk = ids.slice(index, index + ID_CHUNK);
        const placeholders = chunk.map(() => "?").join(",");
        await d1Run(
            `UPDATE sessions_meta SET last_body_sync_at = ?, updated_at = ?
             WHERE user_id = ? AND id IN (${placeholders})`,
            now,
            now,
            userId,
            ...chunk,
        );
    }
    return getBaseResponse({ success: true, status: 200, data: { marked: ids.length } });
});

export default basic;
