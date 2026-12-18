import type { AppEnv } from "../../lib/env";
import { decryptSessionText, messageContext, partContext } from "./sessionCrypto";
import { buildThreadRows, RAW_LIMIT, type RawMessageInput, type RawPartInput, type ThreadRow } from "./threadRows";

// 웹 스레드는 SessionRoom DO에서 읽는다. 세션 본문(session_message / session_part)은
// 그 객체의 SQLite에 암호문으로만 있고, Worker가 복호화한 뒤 화면 행으로 바꾼다.
// 세션 소유 확인은 호출부(라우트)가 D1 레지스트리로 먼저 한다.

export function sessionRoomStub(env: AppEnv, sessionId: string): DurableObjectStub {
    return env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(`session:${sessionId}`));
}

interface RoomPart extends RawPartInput {
    ordinal: number;
    type: string;
}

interface RoomThread {
    messages?: RawMessageInput[];
    parts?: RoomPart[];
}

export async function readSessionThread(
    env: AppEnv,
    userId: string,
    sessionId: string,
): Promise<{ messages: ThreadRow[]; truncated: boolean }> {
    const response = await sessionRoomStub(env, sessionId).fetch(
        `https://session/thread?limit=${RAW_LIMIT}`,
    );
    if (!response.ok) {
        throw new Error(`session thread failed: ${response.status}`);
    }
    const data = (await response.json()) as RoomThread;
    const rawMessages = Array.isArray(data.messages) ? data.messages : [];
    const rawParts = Array.isArray(data.parts) ? data.parts : [];
    const messages = await Promise.all(
        rawMessages.map(async (row) => ({
            ...row,
            data: await decryptSessionText(userId, messageContext(sessionId, row.id, row.type), row.data),
        })),
    );
    const parts = await Promise.all(
        rawParts.map(async (row) => ({
            messageId: row.messageId,
            data: await decryptSessionText(
                userId,
                partContext(sessionId, row.messageId, row.ordinal, row.type),
                row.data,
            ),
        })),
    );
    return buildThreadRows(messages, parts);
}

// 폴링 비용을 줄이는 버전. DO가 append마다 갱신하는 최신 메시지/수정 시각을 쓴다.
export async function sessionThreadVersion(env: AppEnv, sessionId: string): Promise<string> {
    const response = await sessionRoomStub(env, sessionId).fetch("https://session/version");
    if (!response.ok) {
        throw new Error(`session version failed: ${response.status}`);
    }
    const data = (await response.json()) as { version?: { id: string; at: number } | null };
    return data.version ? `${data.version.id}:${data.version.at}` : "0:0";
}
