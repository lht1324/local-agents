// 세션 하나의 SQLite. 메시지/파트/상태/버전을 이 객체가 소유한다.
//
// D1이 아니라 DO를 쓰는 이유:
//  - 세션은 "원자적으로 갱신되는 단위"이고, DO는 이름(session id)으로 바로 라우팅된다.
//  - D1 바인딩은 배포 시 고정이라 세션마다 DB를 고를 수 없다.
//  - 세션당 10GB, 행 8MB까지 허용된다 (D1은 10GB/2MB).
//
// SQLite 한도:
//  - bound parameter 100개/쿼리 → 아래 청크 상수로 나눠 넣는다.
//  - SQL 문 100KB, 컬럼 100개.

export interface SessionMessageRow {
    id: string;
    type: string;
    timeCreated: number;
    timeUpdated: number | null;
    data: string;
    deviceId: string;
}

export interface SessionPartRow {
    messageId: string;
    ordinal: number;
    type: string;
    callId: string | null;
    timeCreated: number;
    timeUpdated: number | null;
    data: string;
    deviceId: string;
}

export interface SessionStateRow {
    title: string | null;
    directory: string | null;
    agent: string | null;
    model: string | null;
    revert: string | null;
    parentId: string | null;
    provider: string | null;
    updatedAt: number;
    deviceId: string;
}

interface AppendBody {
    messages?: unknown;
    parts?: unknown;
    state?: unknown;
}

export interface PrivateMessageRow {
    id: string;
    timeCreated: number;
    timeUpdated: number | null;
    payload: string;
    deviceId: string;
}

export interface PrivatePartRow {
    messageId: string;
    ordinal: number;
    timeCreated: number;
    timeUpdated: number | null;
    payload: string;
    deviceId: string;
}

export interface PrivateStateRow {
    updatedAt: number;
    payload: string;
    deviceId: string;
}

interface PrivateAppendBody {
    shareId?: unknown;
    shareEpoch?: unknown;
    keyVersion?: unknown;
    messages?: unknown;
    parts?: unknown;
    state?: unknown;
}

interface PrivateMetaRow {
    shareId: string;
    shareEpoch: number;
    keyVersion: number;
}

// 6컬럼 × 16행 = 96, 8컬럼 × 12행 = 96 (한도 100)
const MSG_CHUNK = 16;
const PART_CHUNK = 12;

function json(value: unknown, status = 200): Response {
    return new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
    });
}

export class SessionRoom implements DurableObject {
    private readonly ctx: DurableObjectState;

    constructor(ctx: DurableObjectState) {
        this.ctx = ctx;
        this.ensureSchema();
    }

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        try {
            if (url.pathname === "/append" && request.method === "POST") {
                return await this.append(request);
            }
            if (url.pathname === "/list") {
                return this.list(url);
            }
            if (url.pathname === "/recent") {
                return this.recent(url);
            }
            if (url.pathname === "/thread") {
                return this.thread(url);
            }
            if (url.pathname === "/version") {
                return this.version();
            }
            if (url.pathname === "/watermark") {
                return this.watermark(url);
            }
            if (url.pathname === "/state") {
                return json({ state: this.stateRow() });
            }
            if (url.pathname === "/init-private" && request.method === "POST") {
                return await this.initPrivate(request);
            }
            if (url.pathname === "/clear" && request.method === "POST") {
                return this.clearAll();
            }
            if (url.pathname === "/append-private" && request.method === "POST") {
                return await this.appendPrivate(request);
            }
            if (url.pathname === "/list-private") {
                return this.listPrivate(url);
            }
            if (url.pathname === "/watermark-private") {
                return this.watermarkPrivate(url);
            }
            return json({ error: "not found" }, 404);
        } catch (error) {
            console.error("[session-room]", error);
            return json({ error: "internal" }, 500);
        }
    }

    private ensureSchema(): void {
        const sql = this.ctx.storage.sql;
        sql.exec(`CREATE TABLE IF NOT EXISTS session_message (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            time_created INTEGER NOT NULL,
            time_updated INTEGER,
            data TEXT NOT NULL,
            device_id TEXT NOT NULL
        )`);
        sql.exec(`CREATE INDEX IF NOT EXISTS session_message_cursor_idx
            ON session_message(time_created, id)`);
        sql.exec(`CREATE TABLE IF NOT EXISTS session_part (
            message_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            type TEXT NOT NULL,
            call_id TEXT,
            time_created INTEGER NOT NULL,
            time_updated INTEGER,
            data TEXT NOT NULL,
            device_id TEXT NOT NULL,
            PRIMARY KEY (message_id, ordinal)
        )`);
        sql.exec(`CREATE INDEX IF NOT EXISTS session_part_message_idx
            ON session_part(message_id)`);
        sql.exec(`CREATE TABLE IF NOT EXISTS session_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            title TEXT,
            directory TEXT,
            agent TEXT,
            model TEXT,
            revert TEXT,
            parent_id TEXT,
            provider TEXT,
            updated_at INTEGER NOT NULL,
            device_id TEXT NOT NULL
        )`);
        sql.exec(`CREATE TABLE IF NOT EXISTS session_version (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            message_id TEXT,
            at INTEGER
        )`);

        // Private은 행 전체를 클라이언트 암호문 payload에 담는다.
        // 서버는 upsert/정렬/커서용 필드만 평문으로 보관한다.
        sql.exec(`CREATE TABLE IF NOT EXISTS private_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            share_id TEXT NOT NULL,
            share_epoch INTEGER NOT NULL,
            key_version INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        )`);
        sql.exec(`CREATE TABLE IF NOT EXISTS private_message (
            id TEXT PRIMARY KEY,
            time_created INTEGER NOT NULL,
            time_updated INTEGER,
            payload TEXT NOT NULL,
            device_id TEXT NOT NULL
        )`);
        sql.exec(`CREATE INDEX IF NOT EXISTS private_message_cursor_idx
            ON private_message(time_created, id)`);
        sql.exec(`CREATE TABLE IF NOT EXISTS private_part (
            message_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            time_created INTEGER NOT NULL,
            time_updated INTEGER,
            payload TEXT NOT NULL,
            device_id TEXT NOT NULL,
            PRIMARY KEY (message_id, ordinal)
        )`);
        sql.exec(`CREATE INDEX IF NOT EXISTS private_part_message_idx
            ON private_part(message_id)`);
        sql.exec(`CREATE TABLE IF NOT EXISTS private_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            updated_at INTEGER NOT NULL,
            payload TEXT NOT NULL,
            device_id TEXT NOT NULL
        )`);
    }

    private async append(request: Request): Promise<Response> {
        const body = (await request.json()) as AppendBody;
        const messages = Array.isArray(body.messages) ? (body.messages as SessionMessageRow[]) : [];
        const parts = Array.isArray(body.parts) ? (body.parts as SessionPartRow[]) : [];
        const state =
            body.state && typeof body.state === "object" ? (body.state as SessionStateRow) : null;
        const sql = this.ctx.storage.sql;

        for (let index = 0; index < messages.length; index += MSG_CHUNK) {
            const chunk = messages.slice(index, index + MSG_CHUNK);
            const values = chunk.map(() => "(?,?,?,?,?,?)").join(",");
            const params = chunk.flatMap((row) => [
                row.id,
                row.type,
                row.timeCreated,
                row.timeUpdated ?? null,
                row.data,
                row.deviceId,
            ]);
            sql.exec(
                `INSERT INTO session_message
                    (id, type, time_created, time_updated, data, device_id)
                 VALUES ${values}
                 ON CONFLICT(id) DO UPDATE SET
                    type = excluded.type,
                    time_created = excluded.time_created,
                    time_updated = excluded.time_updated,
                    data = excluded.data,
                    device_id = session_message.device_id
                 WHERE coalesce(excluded.time_updated, excluded.time_created)
                    >= coalesce(session_message.time_updated, session_message.time_created)`,
                ...params,
            );
        }

        for (let index = 0; index < parts.length; index += PART_CHUNK) {
            const chunk = parts.slice(index, index + PART_CHUNK);
            const values = chunk.map(() => "(?,?,?,?,?,?,?,?)").join(",");
            const params = chunk.flatMap((row) => [
                row.messageId,
                row.ordinal,
                row.type,
                row.callId ?? null,
                row.timeCreated,
                row.timeUpdated ?? null,
                row.data,
                row.deviceId,
            ]);
            sql.exec(
                `INSERT INTO session_part
                    (message_id, ordinal, type, call_id, time_created, time_updated, data, device_id)
                 VALUES ${values}
                 ON CONFLICT(message_id, ordinal) DO UPDATE SET
                    type = excluded.type,
                    call_id = excluded.call_id,
                    time_created = excluded.time_created,
                    time_updated = excluded.time_updated,
                    data = excluded.data,
                    device_id = session_part.device_id
                 WHERE coalesce(excluded.time_updated, excluded.time_created)
                    >= coalesce(session_part.time_updated, session_part.time_created)`,
                ...params,
            );
        }

        if (state) {
            sql.exec(
                `INSERT INTO session_state
                    (id, title, directory, agent, model, revert, parent_id, provider, updated_at, device_id)
                 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    title = coalesce(excluded.title, session_state.title),
                    directory = coalesce(excluded.directory, session_state.directory),
                    agent = coalesce(excluded.agent, session_state.agent),
                    model = coalesce(excluded.model, session_state.model),
                    revert = excluded.revert,
                    parent_id = coalesce(excluded.parent_id, session_state.parent_id),
                    provider = coalesce(excluded.provider, session_state.provider),
                    updated_at = excluded.updated_at`,
                state.title ?? null,
                state.directory ?? null,
                state.agent ?? null,
                state.model ?? null,
                state.revert ?? null,
                state.parentId ?? null,
                state.provider ?? null,
                state.updatedAt,
                state.deviceId,
            );
        }

        // 버전은 세션 전체의 최신 메시지 기준. at은 매 append마다 갱신해
        // 같은 메시지의 내용 변경(파트 추가 등)도 수신 측이 감지하게 한다.
        const latest = sql
            .exec(`SELECT id FROM session_message ORDER BY time_created DESC, id DESC LIMIT 1`)
            .toArray()[0] as { id?: string } | undefined;
        if (latest?.id) {
            sql.exec(
                `INSERT INTO session_version (id, message_id, at) VALUES (1, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    message_id = excluded.message_id,
                    at = excluded.at`,
                latest.id,
                Date.now(),
            );
        }

        return json({ messages: messages.length, parts: parts.length });
    }

    private list(url: URL): Response {
        const sinceTime = Number(url.searchParams.get("sinceTime") ?? 0);
        const sinceId = url.searchParams.get("sinceId") ?? "";
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 200)));
        const hasCursor = sinceTime > 0 || sinceId.length > 0;
        const where = hasCursor
            ? "(time_created > ? OR (time_created = ? AND id > ?))"
            : "1 = 1";
        const params = hasCursor ? [sinceTime, sinceTime, sinceId] : [];
        const sql = this.ctx.storage.sql;

        const messages = sql
            .exec(
                `SELECT id, type, time_created AS timeCreated, time_updated AS timeUpdated,
                        data, device_id AS deviceId
                 FROM session_message
                 WHERE ${where}
                 ORDER BY time_created ASC, id ASC
                 LIMIT ?`,
                ...params,
                limit,
            )
            .toArray();
        const parts = sql
            .exec(
                `SELECT message_id AS messageId, ordinal, type, call_id AS callId,
                        time_created AS timeCreated, time_updated AS timeUpdated,
                        data, device_id AS deviceId
                 FROM session_part
                 WHERE message_id IN (
                    SELECT id FROM session_message
                    WHERE ${where}
                    ORDER BY time_created ASC, id ASC
                    LIMIT ?
                 )
                 ORDER BY message_id, ordinal`,
                ...params,
                limit,
            )
            .toArray();
        const total = Number(
            (sql.exec(`SELECT count(*) AS n FROM session_message`).toArray()[0] as { n?: number })
                ?.n ?? 0,
        );
        const last = messages.at(-1) as { timeCreated?: number; id?: string } | undefined;
        return json({
            messages,
            parts,
            state: this.stateRow(),
            total,
            hasMore: messages.length === limit,
            nextCursor:
                last && typeof last.timeCreated === "number" && typeof last.id === "string"
                    ? { timeCreated: last.timeCreated, id: last.id }
                    : null,
        });
    }

    private recent(url: URL): Response {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 200)));
        const sql = this.ctx.storage.sql;
        const messages = sql
            .exec(
                `SELECT id, type, time_created AS timeCreated, time_updated AS timeUpdated,
                        data, device_id AS deviceId
                 FROM session_message
                 ORDER BY time_created DESC, id DESC
                 LIMIT ?`,
                limit,
            )
            .toArray()
            .reverse();
        const parts = sql
            .exec(
                `SELECT message_id AS messageId, ordinal, type, call_id AS callId,
                        time_created AS timeCreated, time_updated AS timeUpdated,
                        data, device_id AS deviceId
                 FROM session_part
                 WHERE message_id IN (
                    SELECT id FROM session_message
                    ORDER BY time_created DESC, id DESC
                    LIMIT ?
                 )
                 ORDER BY message_id, ordinal`,
                limit,
            )
            .toArray();
        const total = Number(
            (sql.exec(`SELECT count(*) AS n FROM session_message`).toArray()[0] as { n?: number })
                ?.n ?? 0,
        );
        return json({ messages, parts, state: this.stateRow(), total });
    }

    // 이 기기가 마지막으로 올린 위치. 첫 업로드면 null → 데몬이 전체를 보낸다.
    private watermark(url: URL): Response {
        const deviceId = url.searchParams.get("deviceId") ?? "";
        if (!deviceId) {
            return json({ watermark: null });
        }
        const sql = this.ctx.storage.sql;
        const last = sql
            .exec(
                `SELECT time_created AS timeCreated, id
                 FROM session_message
                 WHERE device_id = ?
                 ORDER BY time_created DESC, id DESC
                 LIMIT 1`,
                deviceId,
            )
            .toArray()[0] as { timeCreated?: number; id?: string } | undefined;
        if (!last?.id || typeof last.timeCreated !== "number") {
            return json({ watermark: null });
        }
        // 스트리밍 중 data가 바뀐 행을 다시 보내기 위한 수정 워터마크.
        const updated = sql
            .exec(
                `SELECT max(coalesce(time_updated, time_created)) AS m
                 FROM session_message WHERE device_id = ?`,
                deviceId,
            )
            .toArray()[0] as { m?: number | null } | undefined;
        return json({
            watermark: {
                timeCreated: last.timeCreated,
                id: last.id,
                timeUpdated: typeof updated?.m === "number" ? updated.m : last.timeCreated,
            },
        });
    }

    // 웹 스레드용. 최신 원본 행을 가공하지 않고 그대로 내린다.
    // data는 Worker에서 암호화된 상태이므로 DO는 파싱하지 않는다.
    private thread(url: URL): Response {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 400)));
        const sql = this.ctx.storage.sql;
        const messages = sql
            .exec(
                `SELECT id, type, time_created AS timeCreated, data
                 FROM session_message
                 ORDER BY time_created DESC, id DESC
                 LIMIT ?`,
                limit,
            )
            .toArray() as unknown as { id: string; type: string; timeCreated: number; data: string }[];
        const assistantIds = messages.filter((message) => message.type === "assistant").map((message) => message.id);

        const parts: { messageId: string; ordinal: number; type: string; data: string }[] = [];
        // IN (...) bound parameter 100개 제한. 90개씩 끊는다.
        for (let index = 0; index < assistantIds.length; index += 90) {
            const chunk = assistantIds.slice(index, index + 90);
            const placeholders = chunk.map(() => "?").join(",");
            const fetched = sql
                .exec(
                    `SELECT message_id AS messageId, ordinal, type, data
                     FROM session_part
                     WHERE message_id IN (${placeholders}) AND type IN ('text', 'tool')
                     ORDER BY message_id, ordinal`,
                    ...chunk,
                )
                .toArray() as unknown as { messageId: string; ordinal: number; type: string; data: string }[];
            parts.push(...fetched);
        }
        return json({ messages, parts });
    }

    private privateMeta(): PrivateMetaRow | null {
        const row = this.ctx.storage.sql
            .exec(
                `SELECT share_id AS shareId, share_epoch AS shareEpoch, key_version AS keyVersion
                 FROM private_meta WHERE id = 1`,
            )
            .toArray()[0] as unknown as PrivateMetaRow | undefined;
        return row ?? null;
    }

    private async initPrivate(request: Request): Promise<Response> {
        let body: { shareId?: unknown; shareEpoch?: unknown; keyVersion?: unknown };
        try {
            body = (await request.json()) as typeof body;
        } catch {
            return json({ error: "invalid json" }, 400);
        }
        const shareId = typeof body.shareId === "string" && body.shareId.length > 0 ? body.shareId : null;
        const shareEpoch = typeof body.shareEpoch === "number" && Number.isInteger(body.shareEpoch) && body.shareEpoch >= 1
            ? body.shareEpoch
            : null;
        const keyVersion = typeof body.keyVersion === "number" && Number.isInteger(body.keyVersion) && body.keyVersion >= 1
            ? body.keyVersion
            : null;
        if (!shareId || shareEpoch === null || keyVersion === null) {
            return json({ error: "shareId, shareEpoch and keyVersion are required" }, 400);
        }
        const sql = this.ctx.storage.sql;
        sql.exec(`DELETE FROM private_message`);
        sql.exec(`DELETE FROM private_part`);
        sql.exec(`DELETE FROM private_state`);
        sql.exec(`DELETE FROM private_meta`);
        sql.exec(`DELETE FROM session_version`);
        sql.exec(
            `INSERT INTO private_meta (id, share_id, share_epoch, key_version, updated_at)
             VALUES (1, ?, ?, ?, ?)`,
            shareId,
            shareEpoch,
            keyVersion,
            Date.now(),
        );
        return json({ shareId, shareEpoch, keyVersion });
    }

    private clearAll(): Response {
        const sql = this.ctx.storage.sql;
        for (const table of [
            "session_message",
            "session_part",
            "session_state",
            "session_version",
            "private_message",
            "private_part",
            "private_state",
            "private_meta",
        ]) {
            sql.exec(`DELETE FROM ${table}`);
        }
        return json({ cleared: true });
    }

    private async appendPrivate(request: Request): Promise<Response> {
        let body: PrivateAppendBody;
        try {
            body = (await request.json()) as PrivateAppendBody;
        } catch {
            return json({ error: "invalid json" }, 400);
        }
        const shareId = typeof body.shareId === "string" ? body.shareId : "";
        const shareEpoch = typeof body.shareEpoch === "number" ? body.shareEpoch : 0;
        const keyVersion = typeof body.keyVersion === "number" ? body.keyVersion : 0;
        const meta = this.privateMeta();
        if (
            !meta ||
            meta.shareId !== shareId ||
            meta.shareEpoch !== shareEpoch ||
            meta.keyVersion !== keyVersion
        ) {
            return json({ error: "private share/epoch mismatch" }, 409);
        }

        const messages = (Array.isArray(body.messages) ? body.messages : []) as PrivateMessageRow[];
        const parts = (Array.isArray(body.parts) ? body.parts : []) as PrivatePartRow[];
        const state =
            body.state && typeof body.state === "object" ? (body.state as PrivateStateRow) : null;
        const sql = this.ctx.storage.sql;

        for (let index = 0; index < messages.length; index += MSG_CHUNK) {
            const chunk = messages.slice(index, index + MSG_CHUNK);
            const values = chunk.map(() => "(?,?,?,?,?)").join(",");
            const params = chunk.flatMap((row) => [
                row.id,
                row.timeCreated,
                row.timeUpdated ?? null,
                row.payload,
                row.deviceId,
            ]);
            sql.exec(
                `INSERT INTO private_message
                    (id, time_created, time_updated, payload, device_id)
                 VALUES ${values}
                 ON CONFLICT(id) DO UPDATE SET
                    time_created = excluded.time_created,
                    time_updated = excluded.time_updated,
                    payload = excluded.payload,
                    device_id = private_message.device_id
                 WHERE coalesce(excluded.time_updated, excluded.time_created)
                    >= coalesce(private_message.time_updated, private_message.time_created)`,
                ...params,
            );
        }

        for (let index = 0; index < parts.length; index += PART_CHUNK) {
            const chunk = parts.slice(index, index + PART_CHUNK);
            const values = chunk.map(() => "(?,?,?,?,?,?)").join(",");
            const params = chunk.flatMap((row) => [
                row.messageId,
                row.ordinal,
                row.timeCreated,
                row.timeUpdated ?? null,
                row.payload,
                row.deviceId,
            ]);
            sql.exec(
                `INSERT INTO private_part
                    (message_id, ordinal, time_created, time_updated, payload, device_id)
                 VALUES ${values}
                 ON CONFLICT(message_id, ordinal) DO UPDATE SET
                    time_created = excluded.time_created,
                    time_updated = excluded.time_updated,
                    payload = excluded.payload,
                    device_id = private_part.device_id
                 WHERE coalesce(excluded.time_updated, excluded.time_created)
                    >= coalesce(private_part.time_updated, private_part.time_created)`,
                ...params,
            );
        }

        if (state) {
            sql.exec(
                `INSERT INTO private_state (id, updated_at, payload, device_id)
                 VALUES (1, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    updated_at = excluded.updated_at,
                    payload = excluded.payload
                 WHERE excluded.updated_at >= private_state.updated_at`,
                state.updatedAt,
                state.payload,
                state.deviceId,
            );
        }

        const latest = sql
            .exec(`SELECT id FROM private_message ORDER BY time_created DESC, id DESC LIMIT 1`)
            .toArray()[0] as { id?: string } | undefined;
        if (latest?.id) {
            sql.exec(
                `INSERT INTO session_version (id, message_id, at) VALUES (1, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    message_id = excluded.message_id,
                    at = excluded.at`,
                latest.id,
                Date.now(),
            );
        }
        sql.exec(`UPDATE private_meta SET updated_at = ? WHERE id = 1`, Date.now());

        return json({ messages: messages.length, parts: parts.length });
    }

    private listPrivate(url: URL): Response {
        const sinceTime = Number(url.searchParams.get("sinceTime") ?? 0);
        const sinceId = url.searchParams.get("sinceId") ?? "";
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 200)));
        const hasCursor = sinceTime > 0 || sinceId.length > 0;
        const where = hasCursor
            ? "(time_created > ? OR (time_created = ? AND id > ?))"
            : "1 = 1";
        const params = hasCursor ? [sinceTime, sinceTime, sinceId] : [];
        const sql = this.ctx.storage.sql;

        const messages = sql
            .exec(
                `SELECT id, time_created AS timeCreated, time_updated AS timeUpdated,
                        payload, device_id AS deviceId
                 FROM private_message
                 WHERE ${where}
                 ORDER BY time_created ASC, id ASC
                 LIMIT ?`,
                ...params,
                limit,
            )
            .toArray();
        const parts = sql
            .exec(
                `SELECT message_id AS messageId, ordinal,
                        time_created AS timeCreated, time_updated AS timeUpdated,
                        payload, device_id AS deviceId
                 FROM private_part
                 WHERE message_id IN (
                    SELECT id FROM private_message
                    WHERE ${where}
                    ORDER BY time_created ASC, id ASC
                    LIMIT ?
                 )
                 ORDER BY message_id, ordinal`,
                ...params,
                limit,
            )
            .toArray();
        const total = Number(
            (sql.exec(`SELECT count(*) AS n FROM private_message`).toArray()[0] as { n?: number })
                ?.n ?? 0,
        );
        const last = messages.at(-1) as { timeCreated?: number; id?: string } | undefined;
        const state = sql
            .exec(
                `SELECT updated_at AS updatedAt, payload, device_id AS deviceId
                 FROM private_state WHERE id = 1`,
            )
            .toArray()[0] ?? null;
        return json({
            messages,
            parts,
            state,
            total,
            hasMore: messages.length === limit,
            nextCursor:
                last && typeof last.timeCreated === "number" && typeof last.id === "string"
                    ? { timeCreated: last.timeCreated, id: last.id }
                    : null,
        });
    }

    private watermarkPrivate(url: URL): Response {
        const deviceId = url.searchParams.get("deviceId") ?? "";
        if (!deviceId) {
            return json({ watermark: null });
        }
        const sql = this.ctx.storage.sql;
        const last = sql
            .exec(
                `SELECT time_created AS timeCreated, id
                 FROM private_message
                 WHERE device_id = ?
                 ORDER BY time_created DESC, id DESC
                 LIMIT 1`,
                deviceId,
            )
            .toArray()[0] as { timeCreated?: number; id?: string } | undefined;
        if (!last?.id || typeof last.timeCreated !== "number") {
            return json({ watermark: null });
        }
        const updated = sql
            .exec(
                `SELECT max(coalesce(time_updated, time_created)) AS m
                 FROM private_message WHERE device_id = ?`,
                deviceId,
            )
            .toArray()[0] as { m?: number | null } | undefined;
        return json({
            watermark: {
                timeCreated: last.timeCreated,
                id: last.id,
                timeUpdated: typeof updated?.m === "number" ? updated.m : last.timeCreated,
            },
        });
    }

    private version(): Response {
        const row = this.ctx.storage.sql
            .exec(`SELECT message_id AS id, at FROM session_version WHERE id = 1`)
            .toArray()[0] as { id?: string | null; at?: number | null } | undefined;
        if (!row?.id || typeof row.at !== "number") {
            return json({ version: null });
        }
        return json({ version: { id: row.id, at: row.at } });
    }

    private stateRow(): SessionStateRow | null {
        const row = this.ctx.storage.sql
            .exec(
                `SELECT title, directory, agent, model, revert, parent_id AS parentId,
                        provider, updated_at AS updatedAt, device_id AS deviceId
                 FROM session_state WHERE id = 1`,
            )
            .toArray()[0] as unknown as SessionStateRow | undefined;
        return row ?? null;
    }
}
