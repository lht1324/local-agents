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

// 6컬럼 × 16행 = 96, 8컬럼 × 12행 = 96 (한도 100)
const MSG_CHUNK = 16;
const PART_CHUNK = 12;

function json(value: unknown, status = 200): Response {
    return new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
    });
}

// 웹 화면이 쓰는 필드만 남긴다. 원본 data를 그대로 내리면 한 번에 수 MB가 된다.
// user는 displayText, assistant는 content, compaction은 summary만.
function compactMessageData(type: string, raw: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return "{}";
    }
    if (!parsed || typeof parsed !== "object") {
        return "{}";
    }
    const record = parsed as Record<string, unknown>;
    if (type === "user") {
        const metadata =
            record.metadata && typeof record.metadata === "object"
                ? (record.metadata as Record<string, unknown>)
                : {};
        return JSON.stringify({ metadata: { displayText: metadata.displayText ?? null } });
    }
    if (type === "assistant") {
        return JSON.stringify({ content: Array.isArray(record.content) ? record.content : [] });
    }
    if (type === "compaction") {
        return JSON.stringify({ summary: record.summary ?? null });
    }
    return "{}";
}

function hasInlineContent(raw: string): boolean {
    try {
        const parsed = JSON.parse(raw) as { content?: unknown };
        return Array.isArray(parsed?.content) && parsed.content.length > 0;
    } catch {
        return false;
    }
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

    // 웹 스레드용. 최신 원본 행을 화면 필드만 남겨 내리고,
    // inline content가 빈 assistant 행의 파트(text/tool)를 붙인다.
    private thread(url: URL): Response {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 400)));
        const sql = this.ctx.storage.sql;
        const rows = sql
            .exec(
                `SELECT id, type, time_created AS timeCreated, data
                 FROM session_message
                 ORDER BY time_created DESC, id DESC
                 LIMIT ?`,
                limit,
            )
            .toArray() as unknown as { id: string; type: string; timeCreated: number; data: string }[];
        const messages = rows.map((row) => ({
            id: row.id,
            type: row.type,
            timeCreated: row.timeCreated,
            data: compactMessageData(row.type, row.data),
        }));
        const needsParts = messages
            .filter((message) => message.type === "assistant" && !hasInlineContent(message.data))
            .map((message) => message.id);

        const parts: { messageId: string; data: string }[] = [];
        // IN (...) bound parameter 100개 제한. 90개씩 끊는다.
        for (let index = 0; index < needsParts.length; index += 90) {
            const chunk = needsParts.slice(index, index + 90);
            const placeholders = chunk.map(() => "?").join(",");
            const fetched = sql
                .exec(
                    `SELECT message_id AS messageId, data
                     FROM session_part
                     WHERE message_id IN (${placeholders}) AND type IN ('text', 'tool')
                     ORDER BY message_id, ordinal`,
                    ...chunk,
                )
                .toArray() as unknown as { messageId: string; data: string }[];
            parts.push(...fetched);
        }
        return json({ messages, parts });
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
