import { cloudDelete, cloudGet, cloudPost } from "./cloud";
import { readState } from "./device";
import { canonicalJson, decryptContentText, encryptContent, rowAadBytes } from "./e2ee";
import { getSessionKey } from "./e2eeStore";
import {
    applySessionState,
    applyTabPackageUpsert,
    readRawMessages,
    applySessionParts,
    maxLocalUpdated,
    readRawSessionParts,
    sessionExists,
    readRecentMessages,
    readSessionState,
    type TabPackage,
} from "./localdb";

// 클라우드(session_message)와 로컬 SQLite 사이의 원본 행 동기화.
// 공유(share)된 세션 중 이 기기에 연동(link)된 것만 다룬다.

export interface SharedSession {
    sessionId: string;
    title: string | null;
    parentId: string | null;
    linkedAt: string;
    updatedAt: string | null;
    deletedAt: string | null;
    downCursor: { timeCreated: number; id: string } | null;
    upCursor: { timeCreated: number } | null;
    encryptionMode?: string;
    shareId?: string | null;
    shareEpoch?: number;
    keyVersion?: number;
}

interface RawRow {
    id: string;
    type: string;
    timeCreated: number;
    timeUpdated: number | null;
    data: string;
    deviceId?: string;
}

interface RawPart {
    messageId: string;
    ordinal: number;
    type: string;
    callId: string | null;
    timeCreated: number;
    timeUpdated: number | null;
    data: string;
}

interface PrivateMessageWire {
    id: string;
    timeCreated: number;
    timeUpdated: number | null;
    payload: string;
    deviceId?: string;
}

interface PrivatePartWire {
    messageId: string;
    ordinal: number;
    timeCreated: number;
    timeUpdated: number | null;
    payload: string;
    deviceId?: string;
}

interface PrivateStateWire {
    updatedAt: number;
    payload: string;
    deviceId?: string;
}

interface PrivateLogResponse {
    shareId?: string | null;
    shareEpoch?: number;
    keyVersion?: number;
    messages: PrivateMessageWire[];
    parts: PrivatePartWire[];
    state: PrivateStateWire | null;
    hasMore: boolean;
    total: number | null;
    nextCursor: { timeCreated: number; id: string } | null;
}

interface PrivateContext {
    userId: string;
    deviceId: string;
    shareId: string;
    shareEpoch: number;
    keyVersion: number;
    key: Uint8Array;
}

function privateContext(session: SharedSession): PrivateContext | null {
    if (session.encryptionMode !== "private") {
        return null;
    }
    const state = readState();
    if (!state?.userId || !state.deviceId) {
        return null;
    }
    const shareId = session.shareId ?? null;
    if (!shareId) {
        return null;
    }
    const shareEpoch = session.shareEpoch ?? 1;
    const keyVersion = session.keyVersion ?? 1;
    const stored = getSessionKey(session.sessionId);
    if (
        !stored ||
        stored.shareId !== shareId ||
        stored.shareEpoch !== shareEpoch ||
        stored.keyVersion !== keyVersion
    ) {
        return null;
    }
    return {
        userId: state.userId,
        deviceId: state.deviceId,
        shareId,
        shareEpoch,
        keyVersion,
        key: stored.key,
    };
}

function aadBase(ctx: PrivateContext, sessionId: string) {
    return {
        userId: ctx.userId,
        sessionId,
        shareId: ctx.shareId,
        shareEpoch: ctx.shareEpoch,
        keyVersion: ctx.keyVersion,
    };
}

// assistant 행의 data에 time.completed가 있으면 완료된 답변이다.
function isFinished(data: string): boolean {
    try {
        const parsed = JSON.parse(data) as { time?: { completed?: unknown } };
        return typeof parsed?.time?.completed === "number";
    } catch {
        return true;
    }
}

// 한 요청이 Worker 본문 제한(2MB)을 넘지 않도록 나눈다.
// JSON으로 감싸면 따옴표/개행이 이스케이프되어 커진다. 2MB 한도에 여유를 둔다.
const CHUNK_BYTES = 600_000;

// 공유 목록은 자주 바뀌지 않는다. 5분 캐시로 Neon 조회를 줄인다.
let sharedCache: { at: number; sessions: SharedSession[] } | null = null;
const SHARED_TTL_MS = 5 * 60_000;

export function invalidateSharedCache(): void {
    sharedCache = null;
}

export async function listShared(): Promise<SharedSession[]> {
    if (sharedCache && Date.now() - sharedCache.at < SHARED_TTL_MS) {
        return sharedCache.sessions;
    }
    const body = (await cloudGet("/api/daemon/session-messages/shared")) as { data?: { sessions?: SharedSession[] } };
    const sessions = body.data?.sessions ?? [];
    sharedCache = { at: Date.now(), sessions };
    return sessions;
}

// 탭의 마지막 쓰기 버전(DO가 답한다). Neon을 거치지 않는다.
export async function remoteVersion(sessionId: string): Promise<{ id: string; at: number } | null> {
    const body = (await cloudGet(
        `/api/daemon/session-messages/version?sessionId=${encodeURIComponent(sessionId)}`,
    )) as { data?: { id: string; at: number } | null };
    return body.data ?? null;
}

export interface ShareInfo {
    sessionId: string;
    title: string | null;
    sharedAt: string;
    updatedAt: string | null;
    encryptionMode?: string;
    shareId?: string | null;
    shareEpoch?: number;
    keyVersion?: number;
}

// 사용자의 모든 공유 세션. link 선택기는 이 목록을 써야 한다 (연동 전 기기도 보여야 함).
export async function listShares(): Promise<ShareInfo[]> {
    const body = (await cloudGet("/api/daemon/session-messages/shares")) as { data?: { sessions?: ShareInfo[] } };
    return body.data?.sessions ?? [];
}

export async function shareSession(
    sessionId: string,
    options?: { mode?: "standard" | "private"; shareId?: string },
): Promise<{ encryptionMode?: string; shareId?: string; shareEpoch?: number; keyVersion?: number }> {
    const payload: Record<string, unknown> = { sessionId };
    if (options?.mode) {
        payload.mode = options.mode;
    }
    if (options?.shareId) {
        payload.shareId = options.shareId;
    }
    const body = (await cloudPost("/api/daemon/session-messages/share", payload)) as {
        data?: { encryptionMode?: string; shareId?: string; shareEpoch?: number; keyVersion?: number };
    };
    sharedCache = null;
    return body.data ?? {};
}

export async function linkSession(
    sessionId: string,
    options?: { downCursor?: { timeCreated: number; id: string } },
): Promise<void> {
    const payload: Record<string, unknown> = { sessionId };
    if (options?.downCursor) {
        payload.downCursor = options.downCursor;
    }
    await cloudPost("/api/daemon/session-messages/link", payload);
    sharedCache = null;
}

export async function notifyLinkFinished(): Promise<void> {
    await cloudPost("/api/daemon/session-messages/link-complete", {});
}

export async function removeSharedSession(sessionId: string): Promise<void> {
    await cloudDelete(`/api/daemon/session-messages/share?sessionId=${encodeURIComponent(sessionId)}`);
    sharedCache = null;
}

async function uploadWatermark(sessionId: string): Promise<{ timeCreated: number; id: string; timeUpdated: number } | null> {
    const body = (await cloudGet(
        `/api/daemon/session-messages/watermark?sessionId=${encodeURIComponent(sessionId)}`,
    )) as { data?: { timeCreated: number; id: string; timeUpdated: number } | null };
    return body.data ?? null;
}

// 로컬 행을 클라우드로 올린다. full=true면 처음부터 전부.
export async function uploadSession(
    sessionId: string,
    full = false,
    onProgress?: (done: number, total: number) => void,
    repairLimit?: number,
    session?: SharedSession,
): Promise<number> {
    const ctx = session?.encryptionMode === "private" ? privateContext(session) : null;
    if (session?.encryptionMode === "private" && !ctx) {
        throw new Error("private session key is not available");
    }
    const watermark = full ? null : await uploadWatermark(sessionId);
    const afterMark = readRawMessages(sessionId, watermark);
    let candidates = afterMark;
    if (repairLimit) {
        // 워터마크가 앞서가며 놓친 행(중단된 답변 등)을 최근 N행에서 복구한다.
        const seen = new Set(afterMark.map((row) => row.id));
        const recent = readRecentMessages(sessionId, repairLimit).filter((row) => !seen.has(row.id));
        candidates = [...afterMark, ...recent];
    }
    // AI 답변은 스트리밍 중 계속 갱신된다. 완료된 답변만, 또는 60초 이상 멈춘 것만 보낸다.
    // 단, 뒤에 idle(턴 종료)이 있는 답변은 완료 표시가 늦어도 반드시 함께 보낸다.
    // (idle이 먼저 올라가 워터마크를 앞으로 밀면 그 답변이 영영 누락된다)
    const now = Date.now();
    const idleTimes = candidates.filter((row) => row.type === "idle").map((row) => row.createdAt);
    const rows = candidates.filter((row) => {
        if (row.type !== "assistant" || isFinished(row.data)) {
            return true;
        }
        if (idleTimes.some((at) => at >= row.createdAt)) {
            return true;
        }
        return now - (row.updatedAt ?? row.createdAt) > 60_000;
    });
    const state = readSessionState(sessionId);
    if (rows.length === 0 && !state) {
        return 0;
    }
    let sent = 0;
    const totalRows = rows.length;
    let batch: RawRow[] = [];
    let bytes = 0;

    const flush = async (): Promise<void> => {
        if (batch.length === 0) {
            return;
        }
        const ids = batch.map((row) => row.id);
        const localParts = readRawSessionParts(sessionId, ids);
        if (ctx) {
            const base = aadBase(ctx, sessionId);
            const messages = batch.map((row) => ({
                id: row.id,
                timeCreated: row.timeCreated,
                timeUpdated: row.timeUpdated ?? null,
                deviceId: ctx.deviceId,
                payload: encryptContent(
                    ctx.key,
                    canonicalJson({ type: row.type, data: row.data }),
                    rowAadBytes({ ...base, kind: "message", id: row.id }),
                ),
            }));
            const parts = localParts.map((part) => ({
                messageId: part.messageId,
                ordinal: part.ordinal,
                timeCreated: part.createdAt,
                timeUpdated: part.updatedAt,
                deviceId: ctx.deviceId,
                payload: encryptContent(
                    ctx.key,
                    canonicalJson({ type: part.type, callId: part.callId ?? null, data: part.data }),
                    rowAadBytes({
                        ...base,
                        kind: "part",
                        messageId: part.messageId,
                        ordinal: part.ordinal,
                    }),
                ),
            }));
            const privateState = state
                ? {
                      updatedAt: state.updatedAt,
                      deviceId: ctx.deviceId,
                      payload: encryptContent(
                          ctx.key,
                          canonicalJson({
                              title: state.title,
                              directory: state.directory,
                              agent: state.agent,
                              model: state.model,
                              revert: state.revert,
                              parentId: state.parentId,
                              provider: null,
                          }),
                          rowAadBytes({ ...base, kind: "state" }),
                      ),
                  }
                : null;
            await cloudPost("/api/daemon/session-messages", {
                sessionId,
                shareId: ctx.shareId,
                shareEpoch: ctx.shareEpoch,
                keyVersion: ctx.keyVersion,
                messages,
                parts,
                state: privateState,
            });
        } else {
            const parts = localParts.map((part) => ({
                messageId: part.messageId,
                ordinal: part.ordinal,
                type: part.type,
                callId: part.callId,
                timeCreated: part.createdAt,
                timeUpdated: part.updatedAt,
                data: part.data,
            }));
            await cloudPost("/api/daemon/session-messages", {
                sessionId,
                messages: batch,
                parts,
                state: state
                    ? {
                          title: state.title,
                          directory: state.directory,
                          agent: state.agent,
                          model: state.model,
                          revert: state.revert,
                          parentId: state.parentId,
                          updatedAt: state.updatedAt,
                      }
                    : null,
            });
        }
        sent += batch.length;
        batch = [];
        bytes = 0;
        onProgress?.(sent, totalRows);
    };

    for (const row of rows) {
        const size = JSON.stringify(row.data).length * (ctx ? 2 : 1) + 256;
        if (bytes + size > CHUNK_BYTES && batch.length > 0) {
            await flush();
        }
        batch.push({
            id: row.id,
            type: row.type,
            timeCreated: row.createdAt,
            timeUpdated: row.updatedAt,
            data: row.data,
        });
        bytes += size;
    }
    await flush();
    return sent;
}

interface LogResponse {
    messages: RawRow[];
    parts: RawPart[];
    state: {
        title: string | null;
        agent: string | null;
        model: string | null;
        revert: string | null;
        parentId: string | null;
        deletedAt: number | null;
        updatedAt: number;
    } | null;
    hasMore: boolean;
    total: number | null;
    nextCursor: { timeCreated: number; id: string } | null;
}

function nullableString(value: unknown): string | null {
    return typeof value === "string" ? value : null;
}

function decryptPrivatePage(
    wire: PrivateLogResponse,
    ctx: PrivateContext,
    sessionId: string,
): LogResponse {
    if (
        wire.shareId !== ctx.shareId ||
        (wire.shareEpoch ?? 1) !== ctx.shareEpoch ||
        (wire.keyVersion ?? 1) !== ctx.keyVersion
    ) {
        throw new Error("private share metadata changed");
    }
    const base = aadBase(ctx, sessionId);
    const messages: RawRow[] = (Array.isArray(wire.messages) ? wire.messages : []).map((message) => {
        const plain = JSON.parse(
            decryptContentText(
                ctx.key,
                message.payload,
                rowAadBytes({ ...base, kind: "message", id: message.id }),
            ),
        ) as { type?: unknown; data?: unknown };
        if (typeof plain.type !== "string" || typeof plain.data !== "string") {
            throw new Error("invalid private message payload");
        }
        return {
            id: message.id,
            type: plain.type,
            timeCreated: message.timeCreated,
            timeUpdated: message.timeUpdated,
            data: plain.data,
            deviceId: message.deviceId ?? "",
        };
    });
    const parts: RawPart[] = (Array.isArray(wire.parts) ? wire.parts : []).map((part) => {
        const plain = JSON.parse(
            decryptContentText(
                ctx.key,
                part.payload,
                rowAadBytes({
                    ...base,
                    kind: "part",
                    messageId: part.messageId,
                    ordinal: part.ordinal,
                }),
            ),
        ) as { type?: unknown; callId?: unknown; data?: unknown };
        if (typeof plain.type !== "string" || typeof plain.data !== "string") {
            throw new Error("invalid private part payload");
        }
        return {
            messageId: part.messageId,
            ordinal: part.ordinal,
            type: plain.type,
            callId: typeof plain.callId === "string" ? plain.callId : null,
            timeCreated: part.timeCreated,
            timeUpdated: part.timeUpdated,
            data: plain.data,
        };
    });
    let state: LogResponse["state"] = null;
    if (wire.state) {
        const plain = JSON.parse(
            decryptContentText(ctx.key, wire.state.payload, rowAadBytes({ ...base, kind: "state" })),
        ) as Record<string, unknown>;
        state = {
            title: nullableString(plain.title),
            agent: nullableString(plain.agent),
            model: nullableString(plain.model),
            revert: nullableString(plain.revert),
            parentId: nullableString(plain.parentId),
            deletedAt: null,
            updatedAt: wire.state.updatedAt,
        };
    }
    return {
        messages,
        parts,
        state,
        hasMore: wire.hasMore,
        total: wire.total,
        nextCursor: wire.nextCursor,
    };
}

// 커서 이후 행을 받아 로컬 SQLite에 적용한다. 여러 페이지를 끝까지 받는다.
export async function downloadSession(
    sessionId: string,
    cursor: { timeCreated: number; id: string } | null,
    // 안전 상한일 뿐이다. 200행/페이지 × 1,000 = 20만 행까지 받는다.
    maxPages = 1_000,
    onProgress?: (done: number, total: number | null) => void,
    // 처음 받는 탭은 사용자가 고른 폴더를 쓴다.
    directoryOverride?: string | null,
    session?: SharedSession,
): Promise<{
    applied: number;
    incoming: number;
    // 이번에 적용된 행 중 턴 종료(idle)가 있었는지. 알림을 턴 단위로 모으는 데 쓴다.
    turnEnded: boolean;
    title: string | null;
    cursor: { timeCreated: number; id: string } | null;
}> {
    const ctx = session?.encryptionMode === "private" ? privateContext(session) : null;
    if (session?.encryptionMode === "private" && !ctx) {
        throw new Error("private session key is not available");
    }
    let current = cursor;
    let applied = 0;
    // 이 기기가 올린 행은 "새 메시지 알림"에서 뺀다. (자기 쓰기를 다시 받는 것뿐이다)
    let incoming = 0;
    let turnEnded = false;
    const myDeviceId = readState()?.deviceId ?? null;
    let title: string | null = null;
    let total: number | null = null;

    for (let page = 0; page < maxPages; page += 1) {
        const qs = new URLSearchParams({ sessionId, limit: "200" });
        if (current) {
            qs.set("sinceTime", String(current.timeCreated));
            qs.set("sinceId", current.id);
        }
        const body = (await cloudGet(`/api/daemon/session-messages?${qs.toString()}`)) as {
            data?: LogResponse | PrivateLogResponse;
        };
        if (!body.data) {
            break;
        }
        const data: LogResponse = ctx
            ? decryptPrivatePage(body.data as PrivateLogResponse, ctx, sessionId)
            : (body.data as LogResponse);
        if (data.state?.title) {
            title = data.state.title;
        }
        if (typeof data.total === "number") {
            total = data.total;
        }
        if (data.state?.deletedAt) {
            // 원격에서 삭제된 세션은 로컬 데이터를 건드리지 않는다 (복구 여지를 남긴다).
            break;
        }
        if (data.messages.length > 0) {
            const local = readSessionState(sessionId);
            const directory = directoryOverride ?? local?.directory ?? null;
            const pkg: TabPackage = {
                tabId: sessionId,
                exportedAt: Date.now(),
                flavor: "v2",
                title: data.state?.title ?? null,
                directory,
                repo: null,
                version: null,
                agent: data.state?.agent ?? null,
                modelJson: data.state?.model ?? null,
                messages: data.messages.map((m) => ({
                    id: m.id,
                    type: m.type,
                    seq: 0,
                    createdAt: m.timeCreated,
                    updatedAt: m.timeUpdated,
                    data: m.data,
                })),
                // v2 파트는 applySessionParts로 따로 넣는다 (여기는 v1 part 전용).
                parts: [],
            };
            applyTabPackageUpsert(pkg, data.state?.title ?? null);
            // AI 답변 본문은 session_part에 있다. 메시지 적용 뒤에 넣어야 FK가 맞는다.
            applySessionParts(
                sessionId,
                data.parts.map((part) => ({
                    messageId: part.messageId,
                    ordinal: part.ordinal,
                    type: part.type,
                    callId: part.callId,
                    createdAt: part.timeCreated,
                    updatedAt: part.timeUpdated,
                    data: part.data,
                })),
            );
            if (data.state) {
                applySessionState(sessionId, {
                    title: data.state.title,
                    agent: data.state.agent,
                    model: data.state.model,
                    revert: data.state.revert,
                });
            }
            applied += data.messages.length;
            incoming += myDeviceId
                ? data.messages.filter((m) => m.deviceId !== myDeviceId).length
                : data.messages.length;
            if (data.messages.some((m) => m.type === "idle")) {
                turnEnded = true;
            }
            onProgress?.(applied, total);
        } else if (data.state) {
            applySessionState(sessionId, {
                title: data.state.title,
                agent: data.state.agent,
                model: data.state.model,
                revert: data.state.revert,
            });
        }
        current = data.nextCursor ?? current;
        if (!data.hasMore) {
            return { applied, incoming, turnEnded, title, cursor: current };
        }
    }
    // 상한에 걸린 경우 조용히 자르지 않는다. 다음 동기화가 커서부터 이어받는다.
    console.warn(`  ${sessionId.slice(0, 12)}: stopped at ${applied} messages (page cap). continuing next sync.`);
    return { applied, incoming, turnEnded, title, cursor: current };
}

export interface SyncResult {
    uploaded: number;
    applied: Array<{ sessionId: string; title: string | null; messages: number }>;
}

// 연동된 공유 세션 전체를 한 번 동기화한다. (올린 뒤 받는다)
// 탭별로 마지막으로 본 버전/커서. 이 값이 그대로면 Neon 조회를 건너뛴다.
const gateSeen = new Map<string, string>();
const uploadSeen = new Map<string, number>();
const shareSeen = new Map<string, string>();
// 턴이 끝날 때까지 수신 행 수를 모아 둔다. (알림을 턴 단위로 한 번만)
const pendingIncoming = new Map<string, number>();
// 버전 게이트가 오래 고정되지 않도록 주기적으로 한 번은 확인한다.
const gateSeenAt = new Map<string, number>();
const GATE_MAX_AGE_MS = 60_000;


export async function syncShared(options?: { repairLimit?: number }): Promise<SyncResult> {
    const shared = await listShared();
    let uploaded = 0;
    const applied: SyncResult["applied"] = [];
    for (const session of shared) {
        // 로컬에 없는 탭은 자동으로 만들지 않는다. 폴더 선택이 필요한 수동 link 몫이다.
        // (GUI에서 지운 세션이 다음 동기화에 되살아나는 것을 막는다.)
        if (!sessionExists(session.sessionId)) {
            continue;
        }
        if (session.encryptionMode === "private" && !privateContext(session)) {
            // 승인/키 전달 전이거나 share_id·epoch가 바뀐 상태다. 키가 준비되면 다음 주기에 처리한다.
            continue;
        }
        const shareKey =
            session.encryptionMode === "private"
                ? `${session.shareId ?? ""}:${session.shareEpoch ?? 1}:${session.keyVersion ?? 1}`
                : "standard";
        if (shareSeen.get(session.sessionId) !== shareKey) {
            shareSeen.set(session.sessionId, shareKey);
            gateSeen.delete(session.sessionId);
            gateSeenAt.delete(session.sessionId);
            uploadSeen.delete(session.sessionId);
            pendingIncoming.delete(session.sessionId);
        }
        // 업로드: 로컬 최신 시각이 그대로면 서버 워터마크도 물어보지 않는다.
        const localAt = maxLocalUpdated(session.sessionId);
        const prevUpload = uploadSeen.get(session.sessionId);
        if (options?.repairLimit !== undefined || prevUpload === undefined || localAt > prevUpload) {
            try {
                uploaded += await uploadSession(session.sessionId, false, undefined, options?.repairLimit, session);
                uploadSeen.set(session.sessionId, localAt);
            } catch {
                // 다음 주기가 잡는다
            }
        }
        // 다운로드: DO 버전이 그대로면 Neon 조회를 건너뛴다.
        // 다만 버전을 못 받았거나 게이트가 오래됐으면 건너뛰지 않는다.
        // (커서 폴백 게이트가 고정되면 새 행이 와도 영원히 skip 되는 교착 방지)
        const version = await remoteVersion(session.sessionId).catch(() => null);
        const gate = version ? `v:${version.id}:${version.at}` : null;
        const seenAt = gateSeenAt.get(session.sessionId) ?? 0;
        const stale = Date.now() - seenAt > GATE_MAX_AGE_MS;
        if (gate !== null && !stale && gateSeen.get(session.sessionId) === gate) {
            continue;
        }
        try {
            const result = await downloadSession(
                session.sessionId,
                session.downCursor,
                1_000,
                undefined,
                undefined,
                session,
            );
            session.downCursor = result.cursor;
            gateSeenAt.set(session.sessionId, Date.now());
            if (gate !== null) {
                gateSeen.set(session.sessionId, gate);
            } else {
                gateSeen.delete(session.sessionId);
            }
            // 남의 기기가 쓴 행만 센다. 턴이 끝날 때까지 모았다가 한 번에 알린다.
            if (result.incoming > 0) {
                pendingIncoming.set(
                    session.sessionId,
                    (pendingIncoming.get(session.sessionId) ?? 0) + result.incoming,
                );
            }
            // 턴 종료(idle)가 적용됐을 때만 알림한다. 그 전에는 데이터만 조용히 동기화.
            if (result.turnEnded) {
                const pending = pendingIncoming.get(session.sessionId) ?? 0;
                pendingIncoming.delete(session.sessionId);
                if (pending > 0) {
                    applied.push({ sessionId: session.sessionId, title: result.title, messages: pending });
                }
            }
        } catch {
            // 다음 주기가 잡는다
        }
    }
    return { uploaded, applied };
}
