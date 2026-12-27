import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { checkBillingGate } from "../../../lib/billing";
import { d1First, d1Run } from "../../../lib/d1/client";
import type { AppEnv } from "../../../lib/env";
import type { AuthVariables } from "../../middleware/auth";
import { notifyInBackground } from "../../notify";
import { getBaseResponse } from "../../utils/getBaseResponse";

const EXPIRES_IN_MS = 7 * 24 * 60 * 60 * 1000;
const ACTIVE_MS = 120_000;

interface CommandBody {
    deviceId?: unknown;
    type?: unknown;
    payload?: unknown;
}

// 웹 입력 → 명령 outbox. 대상 기기는 내 것이고 지금 활성이어야 한다.
const commandsRoute = new Hono<{ Bindings: AppEnv; Variables: AuthVariables }>();

commandsRoute.post("/", async (c) => {
    const userId = c.get("userId");
    const gate = await checkBillingGate(userId);
    if (!gate.allowed) {
        return getBaseResponse({ success: false, status: 403, error: "trial_ended" });
    }

    let body: CommandBody;
    try {
        body = (await c.req.json()) as CommandBody;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    if (typeof body.deviceId !== "string" || body.deviceId.length === 0) {
        return getBaseResponse({ success: false, status: 400, error: "deviceId is required" });
    }
    if (typeof body.type !== "string" || body.type.length === 0) {
        return getBaseResponse({ success: false, status: 400, error: "type is required" });
    }

    const target = await d1First<{ lastSeenAt: number | null }>(
        `SELECT last_seen_at AS lastSeenAt FROM devices
         WHERE id = ? AND user_id = ? AND unlinked_at IS NULL
         LIMIT 1`,
        body.deviceId,
        userId,
    );
    if (!target) {
        return getBaseResponse({ success: false, status: 404, error: "device not found" });
    }
    if (!target.lastSeenAt || Date.now() - target.lastSeenAt > ACTIVE_MS) {
        return getBaseResponse({ success: false, status: 409, error: "device is not active" });
    }

    const payloadText = typeof body.payload === "string" ? body.payload : "{}";
    let tabId: string | null = null;
    try {
        const parsed = JSON.parse(payloadText) as { sessionID?: unknown };
        tabId = typeof parsed.sessionID === "string" && parsed.sessionID.length > 0 ? parsed.sessionID : null;
    } catch {
        tabId = null;
    }
    if (tabId) {
        const owned = await d1First<{ encryptionMode: string | null }>(
            `SELECT s.encryption_mode AS encryptionMode
             FROM sessions_meta m
             LEFT JOIN session_share s ON s.session_id = m.id AND s.user_id = m.user_id
             WHERE m.id = ? AND m.user_id = ?
             LIMIT 1`,
            tabId,
            userId,
        );
        if (!owned || owned.encryptionMode === "private") {
            return getBaseResponse({ success: false, status: 404, error: "session not found" });
        }
    }

    const now = Date.now();
    const id = randomUUID();
    await d1Run(
        `INSERT INTO commands
            (id, user_id, device_id, tab_id, type, payload, status, idempotency_key, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        id,
        userId,
        body.deviceId,
        tabId,
        body.type,
        payloadText,
        randomUUID(),
        now + EXPIRES_IN_MS,
        now,
    );
    // 대상 기기가 붙어 있으면 즉시 받는다. 없으면 다음 폴링이 가져간다.
    notifyInBackground(c.executionCtx, userId, { kind: "command", tabId: tabId ?? undefined, id });
    return getBaseResponse({ success: true, status: 201, data: { id, status: "pending" } });
});

export default commandsRoute;
