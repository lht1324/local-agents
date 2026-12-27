import { Hono } from "hono";
import { checkBillingGate } from "../../../lib/billing";
import { d1All, d1Run } from "../../../lib/d1/client";
import type { AppEnv } from "../../../lib/env";
import type { DeviceVariables } from "../../middleware/device";
import { getBaseResponse } from "../../utils/getBaseResponse";

interface SyncSession {
    id?: unknown;
    title?: unknown;
    status?: unknown;
    agent?: unknown;
    model?: unknown;
    provider?: unknown;
    cost?: unknown;
    lastInput?: unknown;
    lastOutput?: unknown;
    lastReasoning?: unknown;
    lastCacheRead?: unknown;
    lastCacheWrite?: unknown;
    msgUser?: unknown;
    msgAssistant?: unknown;
    sessionCreatedAt?: unknown;
    parentId?: unknown;
}

interface SyncApproval {
    id?: unknown;
    sessionID?: unknown;
    action?: unknown;
    resources?: unknown;
    message?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string | null {
    return typeof value === "string" ? value : null;
}

function num(value: unknown): number | null {
    return typeof value === "number" ? value : null;
}

function stamp(value: unknown): number | null {
    if (typeof value === "number") {
        return value;
    }
    if (typeof value === "string") {
        const ms = new Date(value).getTime();
        return Number.isNaN(ms) ? null : ms;
    }
    return null;
}

const daemonSync = new Hono<{ Bindings: AppEnv; Variables: DeviceVariables }>();

// 세션 헤더·승인 거울·카탈로그 upsert
daemonSync.post("/", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const gate = await checkBillingGate(userId);
    if (!gate.allowed) {
        return getBaseResponse({ success: false, status: 403, error: "trial_ended" });
    }
    let body: { sessions?: unknown; approvals?: unknown; catalog?: unknown };
    try {
        body = (await c.req.json()) as { sessions?: unknown; approvals?: unknown; catalog?: unknown };
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }

    const now = Date.now();
    const sessions = Array.isArray(body.sessions) ? (body.sessions as SyncSession[]) : [];
    let reported = 0;

    const privateRows = await d1All<{ sessionId: string }>(
        `SELECT session_id AS sessionId FROM session_share
         WHERE user_id = ? AND encryption_mode = 'private'`,
        userId,
    );
    const privateSessions = new Set(privateRows.map((row) => row.sessionId));

    for (const s of sessions) {
        if (typeof s.id !== "string") {
            continue;
        }
        if (privateSessions.has(s.id)) {
            // Private 세션은 제목·통계·부모 관계를 서버에 저장하지 않는다.
            await d1Run(
                `INSERT INTO sessions_meta
                    (id, user_id, device_id, provider, title, status, last_sync_at, updated_at)
                 VALUES (?, ?, ?, 'opencode', '', 'unknown', ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    last_sync_at = excluded.last_sync_at,
                    updated_at = excluded.updated_at`,
                s.id,
                userId,
                deviceId,
                now,
                now,
            );
            await d1Run(
                `INSERT INTO session_locations (tab_id, device_id, last_seen_at)
                 VALUES (?, ?, ?)
                 ON CONFLICT(tab_id, device_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
                s.id,
                deviceId,
                now,
            );
            reported += 1;
            continue;
        }
        const detail = asRecord(s);
        const createdAt = stamp(s.sessionCreatedAt);
        const model = detail.model ? JSON.stringify(detail.model) : null;
        await d1Run(
            `INSERT INTO sessions_meta
                (id, user_id, device_id, parent_id, provider, title, status, agent, model,
                 cost, last_input, last_output, last_reasoning, last_cache_read, last_cache_write,
                 msg_user, msg_assistant, session_created_at, last_sync_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                user_id = excluded.user_id,
                device_id = excluded.device_id,
                parent_id = excluded.parent_id,
                agent = excluded.agent,
                model = excluded.model,
                status = excluded.status,
                cost = excluded.cost,
                last_input = excluded.last_input,
                last_output = excluded.last_output,
                last_reasoning = excluded.last_reasoning,
                last_cache_read = excluded.last_cache_read,
                last_cache_write = excluded.last_cache_write,
                msg_user = excluded.msg_user,
                msg_assistant = excluded.msg_assistant,
                session_created_at = coalesce(excluded.session_created_at, sessions_meta.session_created_at),
                last_sync_at = excluded.last_sync_at,
                updated_at = excluded.updated_at`,
            s.id,
            userId,
            deviceId,
            str(s.parentId),
            str(detail.provider) ?? "opencode",
            str(detail.title) ?? s.id,
            str(detail.status) ?? "active",
            str(detail.agent),
            model,
            num(s.cost),
            num(s.lastInput),
            num(s.lastOutput),
            num(s.lastReasoning),
            num(s.lastCacheRead),
            num(s.lastCacheWrite),
            num(s.msgUser),
            num(s.msgAssistant),
            createdAt,
            now,
            now,
        );
        // 이 기기가 지금 이 세션을 갖고 있다는 표시 (명령 대상 선택의 근거)
        await d1Run(
            `INSERT INTO session_locations (tab_id, device_id, last_seen_at)
             VALUES (?, ?, ?)
             ON CONFLICT(tab_id, device_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
            s.id,
            deviceId,
            now,
        );
        reported += 1;
    }

    // 이 기기에서 사라진 세션의 위치 표시만 지운다.
    // 방금 올린 행은 last_seen_at = now이므로 now 미만만 지우면 된다.
    if (reported > 0) {
        await d1Run(
            `DELETE FROM session_locations WHERE device_id = ? AND last_seen_at < ?`,
            deviceId,
            now,
        );
    }

    const approvals = Array.isArray(body.approvals) ? (body.approvals as SyncApproval[]) : [];
    let approvalCount = 0;
    if (body.approvals !== undefined) {
        const seen = approvals.filter(
            (a): a is SyncApproval & { id: string; sessionID: string } =>
                typeof a.id === "string" &&
                typeof a.sessionID === "string" &&
                !privateSessions.has(a.sessionID),
        );
        // 먼저 이 기기의 open 승인을 모두 닫고, 로컬에 아직 있는 것만 다시 연다.
        // 예전 구현의 "seen에 없는 것만 resolved"와 결과가 같으면서 IN 목록 제한을 피한다.
        await d1Run(
            `UPDATE pending_approvals SET status = 'resolved', resolved_at = ?
             WHERE device_id = ? AND status = 'open'`,
            now,
            deviceId,
        );
        for (const a of seen) {
            await d1Run(
                `INSERT INTO pending_approvals
                    (id, user_id, device_id, session_id, action, resources, message, status, created_at, resolved_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL)
                 ON CONFLICT(id) DO UPDATE SET
                    user_id = excluded.user_id,
                    device_id = excluded.device_id,
                    session_id = excluded.session_id,
                    action = excluded.action,
                    resources = excluded.resources,
                    message = excluded.message,
                    status = 'open',
                    resolved_at = NULL`,
                a.id,
                userId,
                deviceId,
                a.sessionID,
                str(a.action) ?? "?",
                Array.isArray(a.resources) ? a.resources.join(",") : (str(a.resources) ?? ""),
                str(a.message),
                now,
            );
            approvalCount += 1;
        }
    }

    const catalog = asRecord(body.catalog);
    if (Object.keys(catalog).length > 0) {
        await d1Run(
            `INSERT INTO model_catalog (device_id, payload, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(device_id) DO UPDATE SET
                payload = excluded.payload,
                updated_at = excluded.updated_at`,
            deviceId,
            JSON.stringify(catalog),
            now,
        );
    }

    return getBaseResponse({
        success: true,
        status: 200,
        data: { sessions: sessions.length, approvals: approvalCount },
    });
});

export default daemonSync;
