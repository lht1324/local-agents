import { Hono } from "hono";
import { d1First, d1Run } from "../../../lib/d1/client";
import { DEFAULT_PLAN_ID, planOf } from "../../../lib/plans";
import type { AppEnv } from "../../../lib/env";
import type { DeviceVariables } from "../../middleware/device";
import { getBaseResponse } from "../../utils/getBaseResponse";
import { MIN_DAEMON_VERSION } from "../../../lib/version";

const heartbeat = new Hono<{ Bindings: AppEnv; Variables: DeviceVariables }>();

heartbeat.post("/", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    let body: { platform?: unknown; hostname?: unknown; label?: unknown };
    try {
        body = (await c.req.json()) as { platform?: unknown; hostname?: unknown; label?: unknown };
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const platform = typeof body.platform === "string" ? body.platform : null;
    const hostname = typeof body.hostname === "string" ? body.hostname : null;
    const label = typeof body.label === "string" && body.label.length > 0 ? body.label : null;
    const now = Date.now();

    await d1Run(
        `INSERT INTO devices (id, user_id, label, platform, hostname, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
            last_seen_at = excluded.last_seen_at,
            platform = excluded.platform,
            hostname = excluded.hostname,
            unlinked_at = NULL,
            label = CASE WHEN ? IS NULL THEN devices.label ELSE ? END`,
        deviceId,
        userId,
        label ?? deviceId.slice(0, 8),
        platform,
        hostname,
        now,
        now,
        label,
        label,
    );

    const sub = await d1First<{ intervalSec: number; planId: string }>(
        `SELECT sync_interval_sec AS intervalSec, plan_id AS planId
         FROM subscriptions WHERE user_id = ? LIMIT 1`,
        userId,
    );
    const intervalSec = sub?.intervalSec ?? planOf(sub?.planId ?? DEFAULT_PLAN_ID).syncIntervalSec;
    return getBaseResponse({ success: true, status: 200, data: { intervalSec, minVersion: MIN_DAEMON_VERSION } });
});

export default heartbeat;
