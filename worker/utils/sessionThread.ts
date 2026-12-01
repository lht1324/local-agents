import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../../lib/neon/client";
import { sessionMessages, sessionParts } from "../../lib/neon/schema";
import { buildThreadRows, DISPLAY_LIMIT, parseJson, RAW_LIMIT, type MessageJson, type ThreadRow } from "./threadRows";

// web은 화면에 필요한 값만 받는다. 원본 data를 그대로 내리면 한 번에 수 MB가 된다.
// user는 displayText, assistant는 content, compaction은 summary만 남긴다.
//
// tool 출력에는 JSON \u0000 이스케이프가 섞일 수 있다. jsonb는 이를 거부하므로
// 앞에 백슬래시가 없는 단일 이스케이프만 공백으로 바꾼 뒤 캐스팅한다.
const safeData = sql`(regexp_replace(${sessionMessages.data}, '(?<!\\\\)\\\\u0000', ' ', 'g')::jsonb)`;
const compactData = sql<string>`case
    when ${sessionMessages.type} = 'user' then jsonb_build_object(
        'metadata', jsonb_build_object('displayText', ${safeData} #>> '{metadata,displayText}')
    )::text
    when ${sessionMessages.type} = 'assistant' then jsonb_build_object(
        'content', coalesce(${safeData} -> 'content', '[]'::jsonb)
    )::text
    when ${sessionMessages.type} = 'compaction' then jsonb_build_object(
        'summary', ${safeData} ->> 'summary'
    )::text
    else '{}' end`;

// 파트는 필요한 메시지만, 100개씩 끊어 읽는다.
// 한 번에 다 읽으면 도구 출력까지 수 MB가 되고, 화면 상한(200행)에 금방 닿는다.
const PART_CHUNK = 100;

// 최신 원본 행을 읽어 화면 행으로 바꾼다. 조회만 하고 변환은 threadRows.ts가 한다.
// assistant 본문은 두 형식이다: 예전 것은 message.data.content[], 최근 것은 session_part.
export async function readSessionThread(
    userId: string,
    sessionId: string,
): Promise<{ messages: ThreadRow[]; truncated: boolean }> {
    const db = getDb();
    const rows = await db
        .select({
            id: sessionMessages.id,
            type: sessionMessages.type,
            timeCreated: sessionMessages.timeCreated,
            data: compactData,
        })
        .from(sessionMessages)
        .where(and(eq(sessionMessages.userId, userId), eq(sessionMessages.sessionId, sessionId)))
        .orderBy(desc(sessionMessages.timeCreated), desc(sessionMessages.id))
        .limit(RAW_LIMIT);

    // inline content가 비어 있는 assistant 행만 파트가 필요하다.
    // reasoning은 화면에 쓰지 않으므로 아예 가져오지 않는다 (원본에서 가장 크다).
    const needsParts = rows
        .filter((row) => {
            if (row.type !== "assistant") {
                return false;
            }
            const json = parseJson<MessageJson>(row.data);
            return !(Array.isArray(json?.content) && (json?.content?.length ?? 0) > 0);
        })
        .map((row) => row.id);

    const parts: { messageId: string; data: string }[] = [];
    let built = buildThreadRows(rows, parts);
    for (let index = 0; index < needsParts.length; index += PART_CHUNK) {
        const chunk = needsParts.slice(index, index + PART_CHUNK);
        const fetched = await db
            .select({ messageId: sessionParts.messageId, data: sessionParts.data })
            .from(sessionParts)
            .where(
                and(
                    eq(sessionParts.userId, userId),
                    eq(sessionParts.sessionId, sessionId),
                    inArray(sessionParts.messageId, chunk),
                    inArray(sessionParts.type, ["text", "tool"]),
                ),
            )
            .orderBy(asc(sessionParts.messageId), asc(sessionParts.ordinal));
        parts.push(...fetched);
        built = buildThreadRows(rows, parts);
        if (built.messages.length >= DISPLAY_LIMIT) {
            break;
        }
    }

    return built;
}

// 폴링 비용을 줄이는 버전. 행 데이터는 읽지 않고 최신 수정 시각만 본다.
// 메시지와 파트의 time_updated를 모두 반영해야 스트리밍 중인 답변도 감지된다.
export async function sessionThreadVersion(userId: string, sessionId: string): Promise<string> {
    const db = getDb();
    const messageRows = await db
        .select({
            value: sql<string>`coalesce(max(greatest(coalesce(${sessionMessages.timeUpdated}, 0), ${sessionMessages.timeCreated})), 0)::text`,
        })
        .from(sessionMessages)
        .where(and(eq(sessionMessages.userId, userId), eq(sessionMessages.sessionId, sessionId)));
    const partRows = await db
        .select({
            value: sql<string>`coalesce(max(coalesce(${sessionParts.timeUpdated}, ${sessionParts.timeCreated})), 0)::text`,
        })
        .from(sessionParts)
        .where(and(eq(sessionParts.userId, userId), eq(sessionParts.sessionId, sessionId)));
    return `${messageRows[0]?.value ?? "0"}:${partRows[0]?.value ?? "0"}`;
}
