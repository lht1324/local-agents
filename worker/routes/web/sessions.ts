import { Hono } from "hono";
import { checkBillingGate } from "../../../lib/billing";
import { d1All, d1First } from "../../../lib/d1/client";
import type { AppEnv } from "../../../lib/env";
import type { AuthVariables } from "../../middleware/auth";
import { getBaseResponse } from "../../utils/getBaseResponse";
import { readSessionThread } from "../../utils/sessionThread";

const sessions = new Hono<{ Bindings: AppEnv; Variables: AuthVariables }>();

const ACTIVE_MS = 120_000;

interface SessionListRow {
    id: string;
    title: string | null;
    status: string;
    lastSyncAt: number | null;
    lastBodySyncAt: number | null;
    updatedAt: number;
    hostLabel: string | null;
    shared: number;
    linkedDeviceCount: number;
    encryptionMode: string;
}

// 목록: 내 세션 (소유는 user_id). 헤더·통계는 D1 레지스트리.
sessions.get("/", async (c) => {
    const userId = c.get("userId");
    const gate = await checkBillingGate(userId);
    if (!gate.allowed) {
        return getBaseResponse({ success: false, status: 403, error: "trial_ended" });
    }
    const rows = await d1All<SessionListRow>(
        `SELECT m.id,
                CASE WHEN s.encryption_mode = 'private' THEN NULL ELSE m.title END AS title,
                m.status, m.last_sync_at AS lastSyncAt,
                m.last_body_sync_at AS lastBodySyncAt, m.updated_at AS updatedAt,
                d.label AS hostLabel,
                1 AS shared,
                (SELECT COUNT(*) FROM session_link l
                 WHERE l.session_id = m.id AND l.user_id = m.user_id) AS linkedDeviceCount,
                s.encryption_mode AS encryptionMode
         FROM sessions_meta m
         LEFT JOIN devices d ON d.id = m.device_id
         INNER JOIN session_share s ON s.session_id = m.id AND s.user_id = m.user_id
         WHERE m.user_id = ? AND (m.parent_id IS NULL OR s.encryption_mode = 'private')
         ORDER BY m.last_body_sync_at DESC NULLS LAST, m.session_created_at DESC`,
        userId,
    );

    // 최근에 본문이 동기화된 세션 = 지금 돌고 있는 세션(live). 나머지는 기록만 남은 frozen.
    const LIVE_MS = 40 * 60 * 1000;
    const now = Date.now();

    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            items: rows.map((r) => ({
                ...r,
                encryptionMode: r.encryptionMode === "private" ? "private" : "standard",
                hostLabel: r.encryptionMode === "private" ? null : r.hostLabel,
                shared: r.shared === 1,
                linkedDeviceCount: Number(r.linkedDeviceCount ?? 0),
                lastSyncAt: r.lastSyncAt ? new Date(r.lastSyncAt).toISOString() : null,
                lastBodySyncAt: r.lastBodySyncAt ? new Date(r.lastBodySyncAt).toISOString() : null,
                updatedAt: new Date(r.updatedAt).toISOString(),
                live: r.encryptionMode === "private" ? false : (r.lastBodySyncAt ? now - r.lastBodySyncAt < LIVE_MS : false),
            })),
        },
    });
});

// 상세: 메타 + 승인 + 스레드 + 통계 + 명령 대상 후보
sessions.get("/:id", async (c) => {
    const userId = c.get("userId");
    const id = c.req.param("id");
    const gate = await checkBillingGate(userId);
    if (!gate.allowed) {
        return getBaseResponse({ success: false, status: 403, error: "trial_ended" });
    }

    const meta = await d1First<{
        title: string | null;
        status: string;
        deviceId: string;
        agent: string | null;
        model: string | null;
        cost: number | null;
        lastInput: number | null;
        lastOutput: number | null;
        lastReasoning: number | null;
        lastCacheRead: number | null;
        lastCacheWrite: number | null;
        msgUser: number | null;
        msgAssistant: number | null;
        sessionCreatedAt: number | null;
        lastSyncAt: number | null;
        parentId: string | null;
        deviceLastSeenAt: number | null;
        deviceLabel: string | null;
        shared: number;
        encryptionMode: string;
    }>(
        `SELECT CASE WHEN s.encryption_mode = 'private' THEN NULL ELSE m.title END AS title,
                m.status, m.device_id AS deviceId, m.agent, m.model, m.cost,
                m.last_input AS lastInput, m.last_output AS lastOutput, m.last_reasoning AS lastReasoning,
                m.last_cache_read AS lastCacheRead, m.last_cache_write AS lastCacheWrite,
                m.msg_user AS msgUser, m.msg_assistant AS msgAssistant,
                m.session_created_at AS sessionCreatedAt, m.last_sync_at AS lastSyncAt, m.parent_id AS parentId,
                d.last_seen_at AS deviceLastSeenAt, d.label AS deviceLabel,
                CASE WHEN s.session_id IS NULL THEN 0 ELSE 1 END AS shared,
                COALESCE(s.encryption_mode, 'standard') AS encryptionMode
         FROM sessions_meta m
         LEFT JOIN devices d ON d.id = m.device_id
         LEFT JOIN session_share s ON s.session_id = m.id AND s.user_id = m.user_id
         WHERE m.id = ? AND m.user_id = ?`,
        id,
        userId,
    );
    if (!meta) {
        return getBaseResponse({ success: false, status: 404, error: "session not found" });
    }
    if (meta.encryptionMode === "private") {
        return getBaseResponse({ success: false, status: 404, error: "session not found" });
    }

    const approvals = await d1All<{
        id: string;
        deviceId: string;
        action: string;
        resources: string;
        message: string | null;
    }>(
        `SELECT a.id, a.device_id AS deviceId, a.action, a.resources, a.message
         FROM pending_approvals a
         INNER JOIN devices d ON d.id = a.device_id
         WHERE a.session_id = ? AND a.user_id = ? AND a.status = 'open'
         ORDER BY a.created_at DESC`,
        id,
        userId,
    );

    const linkedRows = await d1All<{ deviceId: string; label: string; lastSeenAt: number | null }>(
        `SELECT l.device_id AS deviceId, d.label, d.last_seen_at AS lastSeenAt
         FROM session_link l
         INNER JOIN devices d ON d.id = l.device_id
         WHERE l.user_id = ? AND l.session_id = ?
         ORDER BY l.linked_at ASC`,
        userId,
        id,
    );

    // 명령 대상 후보 = 이 세션을 가진 내 기기 중 활성(heartbeat 2분)
    const locationRows = await d1All<{ deviceId: string; label: string; lastSeenAt: number | null }>(
        `SELECT l.device_id AS deviceId, d.label, d.last_seen_at AS lastSeenAt
         FROM session_locations l
         INNER JOIN devices d ON d.id = l.device_id
         WHERE l.tab_id = ? AND d.user_id = ? AND d.unlinked_at IS NULL`,
        id,
        userId,
    );
    const now = Date.now();
    const targets = locationRows
        .map((r) => ({
            deviceId: r.deviceId,
            label: r.label,
            lastSeenAt: r.lastSeenAt ? new Date(r.lastSeenAt).toISOString() : null,
            active: r.lastSeenAt ? now - r.lastSeenAt < ACTIVE_MS : false,
        }))
        .sort((a, b) => {
            if (a.active !== b.active) {
                return a.active ? -1 : 1;
            }
            return (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? "");
        });

    // 위치 행이 없는 기존 세션도 현재 호스트가 살아 있으면 후보에 포함
    const hostSeen = meta.deviceLastSeenAt;
    const hostActive = hostSeen ? now - hostSeen < ACTIVE_MS : false;
    if (hostActive && !targets.some((t) => t.deviceId === meta.deviceId)) {
        targets.unshift({
            deviceId: meta.deviceId,
            label: meta.deviceLabel ?? meta.deviceId.slice(0, 8),
            lastSeenAt: hostSeen ? new Date(hostSeen).toISOString() : null,
            active: true,
        });
    }
    const activeTargets = targets.filter((t) => t.active);
    const defaultTarget =
        activeTargets.find((t) => t.deviceId === meta.deviceId)?.deviceId ?? activeTargets[0]?.deviceId ?? null;

    // 원천은 SessionRoom DO의 raw(session_message / session_part). 최신 화면 행 200개까지.
    const thread = await readSessionThread(c.env, userId, id);

    const catalog = await d1First<{ payload: string }>(
        `SELECT payload FROM model_catalog WHERE device_id = ?`,
        defaultTarget ?? meta.deviceId,
    );

    // 이 세션의 서브에이전트(자식) 목록. 대화 중간이 아니라 옆 목록으로 보여준다.
    const children = await d1All<{ id: string; title: string; lastBodySyncAt: number | null }>(
        `SELECT id, title, last_body_sync_at AS lastBodySyncAt
         FROM sessions_meta
         WHERE user_id = ? AND parent_id = ?
         ORDER BY updated_at DESC`,
        userId,
        id,
    );

    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            info: {
                id,
                title: meta.title ?? id,
                status: meta.status ?? "unknown",
                parentId: meta.parentId ?? null,
                readOnly: meta.parentId !== null,
                deviceId: defaultTarget ?? meta.deviceId,
                agent: meta.agent ?? null,
                model: meta.model ?? null,
                lastSyncAt: meta.lastSyncAt ? new Date(meta.lastSyncAt).toISOString() : null,
                deviceLastSeenAt: meta.deviceLastSeenAt
                    ? new Date(meta.deviceLastSeenAt).toISOString()
                    : null,
                hostLabel: meta.deviceLabel ?? null,
                shared: meta.shared === 1,
                linkedDevices: linkedRows.map((row) => ({
                    deviceId: row.deviceId,
                    label: row.label,
                    lastSeenAt: row.lastSeenAt ? new Date(row.lastSeenAt).toISOString() : null,
                })),
            },
            approvals: approvals.map((a) => ({ ...a, message: a.message ?? null })),
            messages: thread.messages,
            messagesTruncated: thread.truncated,
            stats: {
                cost: meta.cost ?? null,
                input: meta.lastInput ?? null,
                output: meta.lastOutput ?? null,
                reasoning: meta.lastReasoning ?? null,
                cacheRead: meta.lastCacheRead ?? null,
                cacheWrite: meta.lastCacheWrite ?? null,
                msgUser: meta.msgUser ?? null,
                msgAssistant: meta.msgAssistant ?? null,
                createdAt: meta.sessionCreatedAt ? new Date(meta.sessionCreatedAt).toISOString() : null,
            },
            subagents: children.map((ch) => ({
                id: ch.id,
                title: ch.title,
                synced: ch.lastBodySyncAt !== null,
            })),
            targets: activeTargets,
            defaultTarget,
            catalogJson: catalog?.payload ?? null,
        },
    });
});

export default sessions;
