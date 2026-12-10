import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { checkBillingGate, trialDaysLeft } from "../../../lib/billing";
import { d1All, d1First } from "../../../lib/d1/client";
import { getDb } from "../../../lib/neon/client";
import type { AppEnv } from "../../../lib/env";
import type { AuthVariables } from "../../middleware/auth";
import { getBaseResponse } from "../../utils/getBaseResponse";

const webAccount = new Hono<{ Bindings: AppEnv; Variables: AuthVariables }>();

// 웹 화면(Profile)이 쓰는 계정 정보. 구독 상태·기기 수·세션 수를 한 번에 준다.
// 프로필(email/name/image)은 Neon Auth 거울 테이블, 나머지는 D1 레지스트리.
webAccount.get("/", async (c) => {
    const userId = c.get("userId");
    const gate = await checkBillingGate(userId);

    const users = await getDb().execute<{
        email: string | null;
        name: string | null;
        image: string | null;
        createdAt: string | null;
    }>(sql`SELECT email, name, image, "createdAt" FROM neon_auth."user" WHERE id = ${userId} LIMIT 1`);
    const userRow = users.rows[0];

    const sub = await d1First<{
        planId: string;
        status: string | null;
        interval: string | null;
        currentPeriodEnd: number | null;
        trialEndsAt: number | null;
        cancelAtPeriodEnd: number;
    }>(
        `SELECT plan_id AS planId, status, interval, current_period_end AS currentPeriodEnd,
                trial_ends_at AS trialEndsAt, cancel_at_period_end AS cancelAtPeriodEnd
         FROM subscriptions WHERE user_id = ? LIMIT 1`,
        userId,
    );

    // 세션은 계정 소유라 기기 유무와 무관하게 센다.
    const deviceRow = await d1First<{ n: number }>(
        `SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND unlinked_at IS NULL`,
        userId,
    );
    const sessionRow = await d1First<{ n: number }>(
        `SELECT COUNT(*) AS n FROM sessions_meta WHERE user_id = ? AND parent_id IS NULL`,
        userId,
    );
    const daysLeft = await trialDaysLeft(userId);

    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            email: userRow?.email ?? null,
            name: userRow?.name ?? null,
            image: userRow?.image ?? null,
            memberSince: userRow?.createdAt ?? null,
            planId: sub?.planId ?? "plan-1",
            status: sub?.status ?? null,
            interval: sub?.interval ?? null,
            currentPeriodEnd: sub?.currentPeriodEnd ? new Date(sub.currentPeriodEnd).toISOString() : null,
            trialEndsAt: sub?.trialEndsAt ? new Date(sub.trialEndsAt).toISOString() : null,
            cancelAtPeriodEnd: sub?.cancelAtPeriodEnd === 1,
            deviceCount: Number(deviceRow?.n ?? 0),
            sessionCount: Number(sessionRow?.n ?? 0),
            daysLeft,
            billingBlocked: !gate.allowed,
        },
    });
});

// 기기 목록 (Devices 화면).
webAccount.get("/devices", async (c) => {
    const userId = c.get("userId");
    const items = await d1All<{
        id: string;
        label: string;
        platform: string | null;
        hostname: string | null;
        lastSeenAt: number | null;
    }>(
        `SELECT id, label, platform, hostname, last_seen_at AS lastSeenAt
         FROM devices WHERE user_id = ? AND unlinked_at IS NULL
         ORDER BY last_seen_at DESC`,
        userId,
    );
    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            items: items.map((r) => ({
                ...r,
                lastSeenAt: r.lastSeenAt ? new Date(r.lastSeenAt).toISOString() : null,
            })),
        },
    });
});

export default webAccount;
