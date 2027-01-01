import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { checkBillingGate } from "../../../lib/billing";
import { getD1 } from "../../../lib/d1/client";
import { isE2eeEnabled, type AppEnv } from "../../../lib/env";
import type { DeviceVariables } from "../../middleware/device";
import { notifyInBackground } from "../../notify";
import { getBaseResponse } from "../../utils/getBaseResponse";
import { decryptSessionText, encryptSessionText, messageContext, partContext, stateContext } from "../../utils/sessionCrypto";

// raw 동기화 — 로컬 SQLite(session_message / part)를 그대로 올리고 내린다.
// 세션 본문은 SessionRoom DO가, 횡단 데이터(공유/링크/커서/목록)는 D1이 들고 있다.

interface RawMessage {
    id?: unknown;
    type?: unknown;
    timeCreated?: unknown;
    timeUpdated?: unknown;
    data?: unknown;
}

interface RawPart {
    messageId?: unknown;
    ordinal?: unknown;
    type?: unknown;
    callId?: unknown;
    timeCreated?: unknown;
    timeUpdated?: unknown;
    data?: unknown;
}

interface RawState {
    title?: unknown;
    directory?: unknown;
    agent?: unknown;
    model?: unknown;
    revert?: unknown;
    parentId?: unknown;
    provider?: unknown;
    updatedAt?: unknown;
}

interface SessionListResponse {
    messages: {
        id: string;
        type: string;
        timeCreated: number;
        timeUpdated: number | null;
        data: string;
        deviceId: string;
    }[];
    parts: {
        messageId: string;
        ordinal: number;
        type: string;
        callId: string | null;
        timeCreated: number;
        timeUpdated: number | null;
        data: string;
        deviceId: string;
    }[];
    state: {
        title: string | null;
        directory: string | null;
        agent: string | null;
        model: string | null;
        revert: string | null;
        parentId: string | null;
        provider: string | null;
        updatedAt: number;
        deviceId: string;
    } | null;
    total: number;
    hasMore: boolean;
    nextCursor: { timeCreated: number; id: string } | null;
}

interface ShareMeta {
    encryptionMode: "standard" | "private";
    shareId: string | null;
    shareEpoch: number;
    keyVersion: number;
    rotationState: string | null;
}

interface PrivateMessageRow {
    id: string;
    timeCreated: number;
    timeUpdated: number | null;
    payload: string;
    deviceId: string;
}

interface PrivatePartRow {
    messageId: string;
    ordinal: number;
    timeCreated: number;
    timeUpdated: number | null;
    payload: string;
    deviceId: string;
}

interface PrivateStateRow {
    updatedAt: number;
    payload: string;
    deviceId: string;
}

interface PrivateListResponse {
    messages: PrivateMessageRow[];
    parts: PrivatePartRow[];
    state: PrivateStateRow | null;
    total: number;
    hasMore: boolean;
    nextCursor: { timeCreated: number; id: string } | null;
}

const daemonLog = new Hono<{ Bindings: AppEnv; Variables: DeviceVariables }>();

function str(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function iso(value: unknown): string | null {
    const n = num(value);
    return n === null ? null : new Date(n).toISOString();
}

async function d1All<T>(query: string, ...params: unknown[]): Promise<T[]> {
    const result = await getD1()
        .prepare(query)
        .bind(...params)
        .all<T>();
    return result.results ?? [];
}

async function d1First<T>(query: string, ...params: unknown[]): Promise<T | null> {
    return (await getD1()
        .prepare(query)
        .bind(...params)
        .first<T>()) ?? null;
}

async function d1Run(query: string, ...params: unknown[]): Promise<void> {
    await getD1()
        .prepare(query)
        .bind(...params)
        .run();
}

async function isShared(userId: string, sessionId: string): Promise<boolean> {
    const row = await d1First<{ n: number }>(
        "SELECT 1 AS n FROM session_share WHERE user_id = ? AND session_id = ? LIMIT 1",
        userId,
        sessionId,
    );
    return row !== null;
}

async function getShareMeta(userId: string, sessionId: string): Promise<ShareMeta | null> {
    const row = await d1First<{
        encryptionMode: string;
        shareId: string | null;
        shareEpoch: number;
        keyVersion: number;
        rotationState: string | null;
    }>(
        `SELECT encryption_mode AS encryptionMode, share_id AS shareId,
                share_epoch AS shareEpoch, key_version AS keyVersion,
                rotation_state AS rotationState
         FROM session_share
         WHERE user_id = ? AND session_id = ?
         LIMIT 1`,
        userId,
        sessionId,
    );
    if (!row) {
        return null;
    }
    return {
        encryptionMode: row.encryptionMode === "private" ? "private" : "standard",
        shareId: row.shareId ?? null,
        shareEpoch: row.shareEpoch ?? 1,
        keyVersion: row.keyVersion ?? 1,
        rotationState: row.rotationState ?? null,
    };
}

async function isActiveE2eeDevice(userId: string, deviceId: string): Promise<boolean> {
    const row = await d1First<{ n: number }>(
        `SELECT 1 AS n FROM device_crypto_keys
         WHERE user_id = ? AND device_id = ? AND status = 'active' AND revoked_at IS NULL
         LIMIT 1`,
        userId,
        deviceId,
    );
    return row !== null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function parsePrivateMessages(value: unknown, deviceId: string): PrivateMessageRow[] | null {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        return null;
    }
    const rows: PrivateMessageRow[] = [];
    for (const item of value) {
        const raw = asRecord(item);
        if (!raw) {
            return null;
        }
        const id = str(raw.id);
        const timeCreated = num(raw.timeCreated);
        const payload = typeof raw.payload === "string" && raw.payload.length > 0 ? raw.payload : null;
        if (!id || timeCreated === null || payload === null) {
            return null;
        }
        rows.push({
            id,
            timeCreated,
            timeUpdated: num(raw.timeUpdated),
            payload,
            deviceId,
        });
    }
    return rows;
}

function parsePrivateParts(value: unknown, deviceId: string): PrivatePartRow[] | null {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        return null;
    }
    const rows: PrivatePartRow[] = [];
    for (const item of value) {
        const raw = asRecord(item);
        if (!raw) {
            return null;
        }
        const messageId = str(raw.messageId);
        const ordinal = num(raw.ordinal);
        const timeCreated = num(raw.timeCreated);
        const payload = typeof raw.payload === "string" && raw.payload.length > 0 ? raw.payload : null;
        if (
            !messageId ||
            ordinal === null ||
            !Number.isInteger(ordinal) ||
            ordinal < 0 ||
            timeCreated === null ||
            payload === null
        ) {
            return null;
        }
        rows.push({
            messageId,
            ordinal,
            timeCreated,
            timeUpdated: num(raw.timeUpdated),
            payload,
            deviceId,
        });
    }
    return rows;
}

function parsePrivateState(value: unknown, deviceId: string): PrivateStateRow | null | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    const raw = asRecord(value);
    if (!raw) {
        return null;
    }
    const updatedAt = num(raw.updatedAt);
    const payload = typeof raw.payload === "string" && raw.payload.length > 0 ? raw.payload : null;
    if (updatedAt === null || payload === null) {
        return null;
    }
    return { updatedAt, payload, deviceId };
}

function sessionStub(env: AppEnv, sessionId: string): DurableObjectStub {
    return env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(`session:${sessionId}`));
}

async function callSession<T>(
    env: AppEnv,
    sessionId: string,
    path: string,
    init?: RequestInit,
): Promise<T | null> {
    const response = await sessionStub(env, sessionId).fetch(`https://session${path}`, init);
    if (!response.ok) {
        return null;
    }
    return (await response.json().catch(() => null)) as T | null;
}

// 세션의 마지막 쓰기 버전. SessionRoom DO가 답한다.
daemonLog.get("/version", async (c) => {
    const userId = c.get("userId");
    const sessionId = c.req.query("sessionId");
    if (!sessionId) {
        return getBaseResponse({ success: false, status: 400, error: "sessionId is required" });
    }
    if (!(await isShared(userId, sessionId))) {
        return getBaseResponse({ success: false, status: 404, error: "session is not shared" });
    }
    const data = await callSession<{ version: { id: string; at: number } | null }>(
        c.env,
        sessionId,
        "/version",
    );
    return getBaseResponse({ success: true, status: 200, data: data?.version ?? null });
});

// 이 기기가 마지막으로 올린 위치. 첫 업로드면 null → 데몬이 전체를 보낸다.
daemonLog.get("/watermark", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const sessionId = c.req.query("sessionId");
    if (!sessionId) {
        return getBaseResponse({ success: false, status: 400, error: "sessionId is required" });
    }
    const share = await getShareMeta(userId, sessionId);
    if (!share) {
        return getBaseResponse({ success: false, status: 404, error: "session is not shared" });
    }
    if (share.encryptionMode === "private" && !isE2eeEnabled()) {
        return getBaseResponse({ success: false, status: 404, error: "private sessions are not enabled" });
    }
    const path = share.encryptionMode === "private" ? "/watermark-private" : "/watermark";
    const data = await callSession<{
        watermark: { timeCreated: number; id: string; timeUpdated: number } | null;
    }>(c.env, sessionId, `${path}?deviceId=${encodeURIComponent(deviceId)}`);
    return getBaseResponse({ success: true, status: 200, data: data?.watermark ?? null });
});

// raw 행 업로드. 데몬이 2MB 이하로 나눠 보낸다 (Worker 본문 제한).
daemonLog.post("/", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const gate = await checkBillingGate(userId);
    if (!gate.allowed) {
        return getBaseResponse({ success: false, status: 403, error: "trial_ended" });
    }
    let body: {
        sessionId?: unknown;
        messages?: unknown;
        parts?: unknown;
        state?: unknown;
        shareId?: unknown;
        shareEpoch?: unknown;
        keyVersion?: unknown;
    };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const sessionId = str(body.sessionId);
    if (!sessionId) {
        return getBaseResponse({ success: false, status: 400, error: "sessionId is required" });
    }
    const share = await getShareMeta(userId, sessionId);
    if (!share) {
        return getBaseResponse({ success: false, status: 404, error: "session is not shared" });
    }

    if (share.encryptionMode === "private") {
        if (!isE2eeEnabled()) {
            return getBaseResponse({ success: false, status: 404, error: "private sessions are not enabled" });
        }
        if (share.rotationState === "staging") {
            return getBaseResponse({ success: false, status: 409, error: "key rotation is in progress" });
        }
        const shareId = str(body.shareId);
        const shareEpoch = num(body.shareEpoch);
        const keyVersion = num(body.keyVersion);
        if (!shareId || shareEpoch === null || keyVersion === null) {
            return getBaseResponse({
                success: false,
                status: 400,
                error: "shareId, shareEpoch and keyVersion are required",
            });
        }
        if (
            shareId !== share.shareId ||
            shareEpoch !== share.shareEpoch ||
            keyVersion !== share.keyVersion
        ) {
            return getBaseResponse({ success: false, status: 409, error: "private share/epoch mismatch" });
        }
        const privateMessages = parsePrivateMessages(body.messages, deviceId);
        const privateParts = parsePrivateParts(body.parts, deviceId);
        const privateState = parsePrivateState(body.state, deviceId);
        if (!privateMessages || !privateParts || privateState === null) {
            return getBaseResponse({ success: false, status: 400, error: "invalid private payload rows" });
        }
        const response = await sessionStub(c.env, sessionId).fetch("https://session/append-private", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                shareId,
                shareEpoch,
                keyVersion,
                messages: privateMessages,
                parts: privateParts,
                state: privateState ?? null,
            }),
        });
        if (!response.ok) {
            const bodyError = (await response.json().catch(() => null)) as { error?: string } | null;
            return getBaseResponse({
                success: false,
                status: response.status,
                error: bodyError?.error ?? "session store failed",
            });
        }

        const now = Date.now();
        await d1Run(
            `UPDATE session_share SET updated_at = ? WHERE user_id = ? AND session_id = ?`,
            now,
            userId,
            sessionId,
        );
        // Private은 제목·통계를 저장하지 않는다. 목록 정렬용 최소 행만 유지한다.
        await d1Run(
            `INSERT INTO sessions_meta
                (id, user_id, device_id, provider, title, status, last_body_sync_at, updated_at)
             VALUES (?, ?, ?, 'opencode', '', 'unknown', ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                last_body_sync_at = excluded.last_body_sync_at,
                updated_at = excluded.updated_at`,
            sessionId,
            userId,
            deviceId,
            now,
            now,
        );

        let lastId: string | null = null;
        let lastAt = 0;
        if (privateMessages.length > 0) {
            const newest = privateMessages.reduce(
                (acc, row) => (row.timeCreated >= acc.timeCreated ? row : acc),
                privateMessages[0],
            );
            lastId = newest.id;
            lastAt = newest.timeCreated;
            await d1Run(
                `INSERT INTO device_cursor
                    (user_id, device_id, session_id, share_id, up_time_created, up_message_id, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(user_id, device_id, session_id) DO UPDATE SET
                    share_id = excluded.share_id,
                    up_time_created = excluded.up_time_created,
                    up_message_id = excluded.up_message_id,
                    updated_at = excluded.updated_at`,
                userId,
                deviceId,
                sessionId,
                share.shareId,
                lastAt,
                lastId,
                now,
            );
            notifyInBackground(c.executionCtx, userId, {
                kind: "log",
                tabId: sessionId,
                id: lastId,
                from: deviceId,
            });
        }
        return getBaseResponse({
            success: true,
            status: 200,
            data: { messages: privateMessages.length, parts: privateParts.length },
        });
    }

    const messages = (Array.isArray(body.messages) ? body.messages : []) as RawMessage[];
    const parts = (Array.isArray(body.parts) ? body.parts : []) as RawPart[];

    const messageRows = messages
        .map((m) => {
            const id = str(m.id);
            const type = str(m.type);
            const data = typeof m.data === "string" ? m.data : null;
            const timeCreated = num(m.timeCreated);
            if (!id || !type || data === null || timeCreated === null) {
                return null;
            }
            return {
                id,
                type,
                timeCreated,
                timeUpdated: num(m.timeUpdated),
                data,
                deviceId,
            };
        })
        .filter((row): row is NonNullable<typeof row> => row !== null);

    const partRows = parts
        .map((p) => {
            const messageId = str(p.messageId);
            const ordinal = num(p.ordinal);
            const type = str(p.type);
            const data = typeof p.data === "string" ? p.data : null;
            const timeCreated = num(p.timeCreated);
            if (!messageId || ordinal === null || !type || data === null || timeCreated === null) {
                return null;
            }
            return {
                messageId,
                ordinal,
                type,
                callId: str(p.callId),
                timeCreated,
                timeUpdated: num(p.timeUpdated),
                data,
                deviceId,
            };
        })
        .filter((row): row is NonNullable<typeof row> => row !== null);

    const rawState = body.state as RawState | undefined;
    const stateRow =
        rawState && typeof rawState === "object"
            ? {
                  title: str(rawState.title),
                  directory: str(rawState.directory),
                  agent: str(rawState.agent),
                  model: str(rawState.model),
                  revert: str(rawState.revert),
                  parentId: str(rawState.parentId),
                  provider: str(rawState.provider),
                  updatedAt: num(rawState.updatedAt) ?? Date.now(),
                  deviceId,
              }
            : null;

    // DO에는 암호문만 저장한다. D1 레지스트리(title, 커서)는 원문 메타데이터만 쓴다.
    const storedMessages = await Promise.all(
        messageRows.map(async (row) => ({
            ...row,
            data: await encryptSessionText(userId, messageContext(sessionId, row.id, row.type), row.data),
        })),
    );
    const storedParts = await Promise.all(
        partRows.map(async (row) => ({
            ...row,
            data: await encryptSessionText(
                userId,
                partContext(sessionId, row.messageId, row.ordinal, row.type),
                row.data,
            ),
        })),
    );
    const storedState = stateRow
        ? {
              ...stateRow,
              title:
                  stateRow.title === null
                      ? null
                      : await encryptSessionText(userId, stateContext(sessionId, "title"), stateRow.title),
              directory:
                  stateRow.directory === null
                      ? null
                      : await encryptSessionText(
                            userId,
                            stateContext(sessionId, "directory"),
                            stateRow.directory,
                        ),
              agent:
                  stateRow.agent === null
                      ? null
                      : await encryptSessionText(userId, stateContext(sessionId, "agent"), stateRow.agent),
              model:
                  stateRow.model === null
                      ? null
                      : await encryptSessionText(userId, stateContext(sessionId, "model"), stateRow.model),
              revert:
                  stateRow.revert === null
                      ? null
                      : await encryptSessionText(userId, stateContext(sessionId, "revert"), stateRow.revert),
          }
        : null;

    if (storedMessages.length > 0 || storedParts.length > 0 || storedState) {
        const appended = await callSession<{ messages: number; parts: number }>(
            c.env,
            sessionId,
            "/append",
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ messages: storedMessages, parts: storedParts, state: storedState }),
            },
        );
        if (!appended) {
            return getBaseResponse({ success: false, status: 500, error: "session store failed" });
        }
    }

    // 목록/헤더 레지스트리. 제목/마지막 활동만 갱신한다 (통계는 이후 단계).
    const now = Date.now();
    const stateTitle = stateRow?.title ?? null;
    await d1Run(
        `INSERT INTO sessions_meta
            (id, user_id, device_id, provider, title, status, last_body_sync_at, updated_at)
         VALUES (?, ?, ?, 'opencode', ?, 'unknown', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
            user_id = excluded.user_id,
            device_id = excluded.device_id,
            title = coalesce(?, sessions_meta.title),
            last_body_sync_at = excluded.last_body_sync_at,
            updated_at = excluded.updated_at`,
        sessionId,
        userId,
        deviceId,
        stateTitle ?? sessionId,
        now,
        now,
        stateTitle,
    );

    let lastId: string | null = null;
    let lastAt = 0;
    if (messageRows.length > 0) {
        const newest = messageRows.reduce(
            (acc, row) => (row.timeCreated >= acc.timeCreated ? row : acc),
            messageRows[0],
        );
        lastId = newest.id;
        lastAt = newest.timeCreated;
        await d1Run(
            `INSERT INTO device_cursor
                (user_id, device_id, session_id, up_time_created, up_message_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id, device_id, session_id) DO UPDATE SET
                up_time_created = excluded.up_time_created,
                up_message_id = excluded.up_message_id,
                updated_at = excluded.updated_at`,
            userId,
            deviceId,
            sessionId,
            lastAt,
            lastId,
            now,
        );
        notifyInBackground(c.executionCtx, userId, {
            kind: "log",
            tabId: sessionId,
            id: lastId,
            from: deviceId,
        });
    }

    return getBaseResponse({
        success: true,
        status: 200,
        data: { messages: messageRows.length, parts: partRows.length },
    });
});

// 커서 이후 행 조회. 데몬이 받아서 로컬 SQLite에 적용한다.
daemonLog.get("/", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const sessionId = c.req.query("sessionId");
    if (!sessionId) {
        return getBaseResponse({ success: false, status: 400, error: "sessionId is required" });
    }
    const share = await getShareMeta(userId, sessionId);
    if (!share) {
        return getBaseResponse({ success: false, status: 404, error: "session is not shared" });
    }
    const sinceTime = Number(c.req.query("sinceTime") ?? 0);
    const sinceId = c.req.query("sinceId") ?? "";
    const limitRaw = Number(c.req.query("limit") ?? 200);
    const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, Math.floor(limitRaw))) : 200;
    const isFull = !(sinceTime > 0 || sinceId.length > 0);

    const qs = new URLSearchParams({ limit: String(limit) });
    if (!isFull) {
        qs.set("sinceTime", String(sinceTime));
        qs.set("sinceId", sinceId);
    }

    if (share.encryptionMode === "private") {
        if (!isE2eeEnabled()) {
            return getBaseResponse({ success: false, status: 404, error: "private sessions are not enabled" });
        }
        const data = await callSession<PrivateListResponse>(
            c.env,
            sessionId,
            `/list-private?${qs.toString()}`,
        );
        if (!data) {
            return getBaseResponse({ success: false, status: 500, error: "session store failed" });
        }
        const last = data.messages[data.messages.length - 1];
        if (last) {
            await d1Run(
                `INSERT INTO device_cursor
                    (user_id, device_id, session_id, share_id, down_time_created, down_message_id, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(user_id, device_id, session_id) DO UPDATE SET
                    share_id = excluded.share_id,
                    down_time_created = excluded.down_time_created,
                    down_message_id = excluded.down_message_id,
                    updated_at = excluded.updated_at`,
                userId,
                deviceId,
                sessionId,
                share.shareId,
                last.timeCreated,
                last.id,
                Date.now(),
            );
        }
        return getBaseResponse({
            success: true,
            status: 200,
            data: {
                shareId: share.shareId,
                shareEpoch: share.shareEpoch,
                keyVersion: share.keyVersion,
                messages: data.messages,
                parts: data.parts,
                state: data.state,
                hasMore: data.hasMore,
                total: isFull ? data.total : null,
                nextCursor: data.nextCursor,
            },
        });
    }

    const data = await callSession<SessionListResponse>(c.env, sessionId, `/list?${qs.toString()}`);
    if (!data) {
        return getBaseResponse({ success: false, status: 500, error: "session store failed" });
    }

    const messages = await Promise.all(
        data.messages.map(async (row) => ({
            ...row,
            data: await decryptSessionText(userId, messageContext(sessionId, row.id, row.type), row.data),
        })),
    );
    const parts = await Promise.all(
        data.parts.map(async (row) => ({
            ...row,
            data: await decryptSessionText(
                userId,
                partContext(sessionId, row.messageId, row.ordinal, row.type),
                row.data,
            ),
        })),
    );
    const state = data.state
        ? {
              title:
                  data.state.title === null
                      ? null
                      : await decryptSessionText(userId, stateContext(sessionId, "title"), data.state.title),
              directory:
                  data.state.directory === null
                      ? null
                      : await decryptSessionText(
                            userId,
                            stateContext(sessionId, "directory"),
                            data.state.directory,
                        ),
              agent:
                  data.state.agent === null
                      ? null
                      : await decryptSessionText(userId, stateContext(sessionId, "agent"), data.state.agent),
              model:
                  data.state.model === null
                      ? null
                      : await decryptSessionText(userId, stateContext(sessionId, "model"), data.state.model),
              revert:
                  data.state.revert === null
                      ? null
                      : await decryptSessionText(userId, stateContext(sessionId, "revert"), data.state.revert),
              parentId: data.state.parentId,
              provider: data.state.provider,
              deletedAt: null,
              updatedAt: data.state.updatedAt,
          }
        : null;

    const last = messages[messages.length - 1];
    if (last) {
        await d1Run(
            `INSERT INTO device_cursor
                (user_id, device_id, session_id, down_time_created, down_message_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id, device_id, session_id) DO UPDATE SET
                down_time_created = excluded.down_time_created,
                down_message_id = excluded.down_message_id,
                updated_at = excluded.updated_at`,
            userId,
            deviceId,
            sessionId,
            last.timeCreated,
            last.id,
            Date.now(),
        );
    }

    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            messages,
            parts,
            state,
            hasMore: data.hasMore,
            total: isFull ? data.total : null,
            nextCursor: data.nextCursor,
        },
    });
});

// 공유 세션 등록. 만든 기기는 자동으로 연동된다.
daemonLog.post("/share", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    let body: { sessionId?: unknown; mode?: unknown; shareId?: unknown };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const sessionId = str(body.sessionId);
    if (!sessionId) {
        return getBaseResponse({ success: false, status: 400, error: "sessionId is required" });
    }
    const rawMode = body.mode ?? "standard";
    if (rawMode !== "standard" && rawMode !== "private") {
        return getBaseResponse({ success: false, status: 400, error: "invalid share mode" });
    }
    const mode: "standard" | "private" = rawMode;
    const existing = await getShareMeta(userId, sessionId);
    if (existing && existing.encryptionMode !== mode) {
        return getBaseResponse({
            success: false,
            status: 409,
            error: "session share mode cannot be changed; remove it first",
        });
    }

    if (mode === "private") {
        if (!isE2eeEnabled()) {
            return getBaseResponse({ success: false, status: 404, error: "private sessions are not enabled" });
        }
        if (existing) {
            return getBaseResponse({ success: false, status: 409, error: "session is already shared" });
        }
        if (!(await isActiveE2eeDevice(userId, deviceId))) {
            return getBaseResponse({ success: false, status: 403, error: "device is not approved for private sessions" });
        }
        const shareId = str(body.shareId) ?? randomUUID();
        const duplicate = await d1First<{ sessionId: string }>(
            `SELECT session_id AS sessionId FROM session_share WHERE share_id = ? LIMIT 1`,
            shareId,
        );
        if (duplicate) {
            return getBaseResponse({ success: false, status: 409, error: "shareId is already in use" });
        }
        const now = Date.now();
        await d1Run(
            `INSERT INTO session_share
                (session_id, user_id, encryption_mode, share_id, crypto_version, share_epoch,
                 key_version, rotation_state, created_at, updated_at)
             VALUES (?, ?, 'private', ?, 1, 1, 1, 'active', ?, ?)`,
            sessionId,
            userId,
            shareId,
            now,
            now,
        );
        await d1Run(
            `INSERT INTO session_link (user_id, session_id, device_id, linked_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(user_id, session_id, device_id) DO UPDATE SET linked_at = excluded.linked_at`,
            userId,
            sessionId,
            deviceId,
            now,
        );
        await d1Run(
            `INSERT INTO sessions_meta
                (id, user_id, device_id, provider, title, status, last_body_sync_at, updated_at)
             VALUES (?, ?, ?, 'opencode', '', 'unknown', NULL, ?)
             ON CONFLICT(id) DO UPDATE SET
                user_id = excluded.user_id,
                device_id = excluded.device_id,
                provider = 'opencode',
                title = '',
                status = 'unknown',
                agent = NULL,
                model = NULL,
                cost = NULL,
                last_input = NULL,
                last_output = NULL,
                last_reasoning = NULL,
                last_cache_read = NULL,
                last_cache_write = NULL,
                msg_user = NULL,
                msg_assistant = NULL,
                parent_id = NULL,
                updated_at = excluded.updated_at`,
            sessionId,
            userId,
            deviceId,
            now,
        );
        const initialized = await callSession<{ shareId: string }>(
            c.env,
            sessionId,
            "/init-private",
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ shareId, shareEpoch: 1, keyVersion: 1 }),
            },
        );
        if (!initialized) {
            await d1Run("DELETE FROM session_link WHERE user_id = ? AND session_id = ?", userId, sessionId);
            await d1Run("DELETE FROM session_share WHERE user_id = ? AND session_id = ?", userId, sessionId);
            await d1Run("DELETE FROM sessions_meta WHERE user_id = ? AND id = ?", userId, sessionId);
            return getBaseResponse({ success: false, status: 500, error: "session store failed" });
        }
        notifyInBackground(c.executionCtx, userId, { kind: "link-changed" });
        return getBaseResponse({
            success: true,
            status: 200,
            data: {
                sessionId,
                shared: true,
                encryptionMode: "private",
                shareId,
                shareEpoch: 1,
                keyVersion: 1,
            },
        });
    }

    const now = Date.now();
    await d1Run(
        `INSERT INTO session_share (session_id, user_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET user_id = excluded.user_id`,
        sessionId,
        userId,
        now,
    );
    await d1Run(
        `INSERT INTO session_link (user_id, session_id, device_id, linked_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, session_id, device_id) DO UPDATE SET linked_at = excluded.linked_at`,
        userId,
        sessionId,
        deviceId,
        now,
    );
    // 목록에 바로 보이도록 최소 레지스트리. 실제 제목은 첫 업로드에서 채운다.
    await d1Run(
        `INSERT INTO sessions_meta (id, user_id, device_id, provider, title, status, updated_at)
         VALUES (?, ?, ?, 'opencode', ?, 'unknown', ?)
         ON CONFLICT(id) DO UPDATE SET
            user_id = excluded.user_id,
            device_id = excluded.device_id,
            updated_at = excluded.updated_at`,
        sessionId,
        userId,
        deviceId,
        sessionId,
        now,
    );
    notifyInBackground(c.executionCtx, userId, { kind: "link-changed" });
    return getBaseResponse({
        success: true,
        status: 200,
        data: { sessionId, shared: true, encryptionMode: "standard" },
    });
});

// 공유 해제. DO 본문과 D1 메타·봉투·epoch·연동을 함께 지운다.
daemonLog.delete("/share", async (c) => {
    const userId = c.get("userId");
    const sessionId = c.req.query("sessionId");
    if (!sessionId) {
        return getBaseResponse({ success: false, status: 400, error: "sessionId is required" });
    }
    const share = await getShareMeta(userId, sessionId);
    if (share) {
        await callSession<{ cleared: boolean }>(c.env, sessionId, "/clear", { method: "POST" });
    }
    await d1Run(
        "DELETE FROM session_key_envelopes WHERE user_id = ? AND session_id = ?",
        userId,
        sessionId,
    );
    await d1Run("DELETE FROM session_epochs WHERE user_id = ? AND session_id = ?", userId, sessionId);
    await d1Run("DELETE FROM session_link WHERE user_id = ? AND session_id = ?", userId, sessionId);
    await d1Run("DELETE FROM session_share WHERE user_id = ? AND session_id = ?", userId, sessionId);
    await d1Run("DELETE FROM device_cursor WHERE user_id = ? AND session_id = ?", userId, sessionId);
    await d1Run("DELETE FROM sessions_meta WHERE user_id = ? AND id = ?", userId, sessionId);
    await d1Run("DELETE FROM pending_approvals WHERE user_id = ? AND session_id = ?", userId, sessionId);
    notifyInBackground(c.executionCtx, userId, { kind: "link-changed" });
    return getBaseResponse({ success: true, status: 200, data: { sessionId, shared: false } });
});

// 이 기기를 공유 세션에 연동. 공유되지 않은 세션은 거부한다.
daemonLog.post("/link", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    let body: { sessionId?: unknown; downCursor?: unknown };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const sessionId = str(body.sessionId);
    if (!sessionId) {
        return getBaseResponse({ success: false, status: 400, error: "sessionId is required" });
    }
    let downCursor: { timeCreated: number; id: string } | null = null;
    if (body.downCursor !== undefined) {
        const row =
            body.downCursor && typeof body.downCursor === "object"
                ? (body.downCursor as Record<string, unknown>)
                : null;
        const timeCreated =
            row && typeof row.timeCreated === "number" && Number.isSafeInteger(row.timeCreated) && row.timeCreated > 0
                ? row.timeCreated
                : null;
        const id = row ? str(row.id) : null;
        if (!row || timeCreated === null || !id) {
            return getBaseResponse({ success: false, status: 400, error: "invalid downCursor" });
        }
        downCursor = { timeCreated, id };
    }
    const share = await getShareMeta(userId, sessionId);
    if (!share) {
        return getBaseResponse({ success: false, status: 404, error: "session is not shared" });
    }
    if (share.encryptionMode === "private") {
        if (!isE2eeEnabled()) {
            return getBaseResponse({ success: false, status: 404, error: "private sessions are not enabled" });
        }
        if (!(await isActiveE2eeDevice(userId, deviceId))) {
            return getBaseResponse({ success: false, status: 403, error: "device is not approved for private sessions" });
        }
    }
    const now = Date.now();
    await d1Run(
        `INSERT INTO session_link (user_id, session_id, device_id, linked_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, session_id, device_id) DO UPDATE SET linked_at = excluded.linked_at`,
        userId,
        sessionId,
        deviceId,
        now,
    );
    if (downCursor) {
        await d1Run(
            `INSERT INTO device_cursor
                (user_id, device_id, session_id, share_id, down_time_created, down_message_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id, device_id, session_id) DO UPDATE SET
                share_id = excluded.share_id,
                down_time_created = excluded.down_time_created,
                down_message_id = excluded.down_message_id,
                updated_at = excluded.updated_at`,
            userId,
            deviceId,
            sessionId,
            share.encryptionMode === "private" ? share.shareId : null,
            downCursor.timeCreated,
            downCursor.id,
            now,
        );
    }
    notifyInBackground(c.executionCtx, userId, { kind: "link-changed" });
    return getBaseResponse({ success: true, status: 200, data: { sessionId, linked: true } });
});

// CLI link가 선택한 세션들을 모두 연동·다운로드한 뒤 호출한다.
// 같은 기기의 데몬이 OpenCode를 자동 재시작할 수 있게 알린다.
daemonLog.post("/link-complete", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    notifyInBackground(c.executionCtx, userId, {
        kind: "link-finished",
        from: deviceId,
    });
    return getBaseResponse({ success: true, status: 200, data: { notified: true } });
});

daemonLog.delete("/link", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const sessionId = c.req.query("sessionId");
    if (!sessionId) {
        return getBaseResponse({ success: false, status: 400, error: "sessionId is required" });
    }
    await d1Run(
        "DELETE FROM session_link WHERE user_id = ? AND device_id = ? AND session_id = ?",
        userId,
        deviceId,
        sessionId,
    );
    notifyInBackground(c.executionCtx, userId, { kind: "link-changed" });
    return getBaseResponse({ success: true, status: 200, data: { sessionId, linked: false } });
});

// 이 사용자의 모든 공유 세션. link 선택기가 쓴다 (아직 연동하지 않은 기기도 보여야 한다).
daemonLog.get("/shares", async (c) => {
    const userId = c.get("userId");
    const rows = await d1All<{
        sessionId: string;
        sharedAt: number;
        title: string | null;
        updatedAt: number | null;
        encryptionMode: string;
        shareId: string | null;
        shareEpoch: number;
        keyVersion: number;
    }>(
        `SELECT s.session_id AS sessionId, s.created_at AS sharedAt,
                CASE WHEN s.encryption_mode = 'private' THEN NULL ELSE m.title END AS title,
                m.updated_at AS updatedAt,
                s.encryption_mode AS encryptionMode, s.share_id AS shareId,
                s.share_epoch AS shareEpoch, s.key_version AS keyVersion
         FROM session_share s
         LEFT JOIN sessions_meta m ON m.id = s.session_id
         WHERE s.user_id = ?`,
        userId,
    );
    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            sessions: rows.map((row) => ({
                sessionId: row.sessionId,
                title: row.title,
                sharedAt: iso(row.sharedAt) ?? new Date(0).toISOString(),
                updatedAt: iso(row.updatedAt),
                encryptionMode: row.encryptionMode === "private" ? "private" : "standard",
                shareId: row.shareId ?? null,
                shareEpoch: row.shareEpoch ?? 1,
                keyVersion: row.keyVersion ?? 1,
            })),
        },
    });
});

// 이 기기에 연동된 공유 세션 목록 + 다운로드 커서. 데몬이 동기화 대상으로 쓴다.
daemonLog.get("/shared", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const rows = await d1All<{
        sessionId: string;
        linkedAt: number;
        title: string | null;
        parentId: string | null;
        updatedAt: number | null;
        encryptionMode: string;
        shareId: string | null;
        shareEpoch: number;
        keyVersion: number;
        downTimeCreated: number | null;
        downMessageId: string | null;
        upTimeCreated: number | null;
    }>(
        `SELECT l.session_id AS sessionId, l.linked_at AS linkedAt,
                CASE WHEN s.encryption_mode = 'private' THEN NULL ELSE m.title END AS title,
                CASE WHEN s.encryption_mode = 'private' THEN NULL ELSE m.parent_id END AS parentId,
                m.updated_at AS updatedAt,
                s.encryption_mode AS encryptionMode, s.share_id AS shareId,
                s.share_epoch AS shareEpoch, s.key_version AS keyVersion,
                c.down_time_created AS downTimeCreated, c.down_message_id AS downMessageId,
                c.up_time_created AS upTimeCreated
         FROM session_link l
         INNER JOIN session_share s
            ON s.session_id = l.session_id AND s.user_id = l.user_id
         LEFT JOIN sessions_meta m ON m.id = l.session_id
         LEFT JOIN device_cursor c
            ON c.user_id = l.user_id AND c.device_id = l.device_id AND c.session_id = l.session_id
           AND c.share_id IS s.share_id
         WHERE l.user_id = ? AND l.device_id = ?`,
        userId,
        deviceId,
    );
    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            sessions: rows.map((row) => ({
                sessionId: row.sessionId,
                title: row.title,
                parentId: row.parentId,
                linkedAt: iso(row.linkedAt) ?? new Date(0).toISOString(),
                updatedAt: iso(row.updatedAt),
                deletedAt: null,
                encryptionMode: row.encryptionMode === "private" ? "private" : "standard",
                shareId: row.shareId ?? null,
                shareEpoch: row.shareEpoch ?? 1,
                keyVersion: row.keyVersion ?? 1,
                downCursor:
                    row.downTimeCreated && row.downMessageId
                        ? { timeCreated: row.downTimeCreated, id: row.downMessageId }
                        : null,
                upCursor:
                    row.upTimeCreated !== null ? { timeCreated: row.upTimeCreated } : null,
            })),
        },
    });
});

export default daemonLog;
