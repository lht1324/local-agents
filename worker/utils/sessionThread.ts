import type { AppEnv } from "../../lib/env";
import { buildThreadRows, RAW_LIMIT, type RawMessageInput, type RawPartInput, type ThreadRow } from "./threadRows";

// 웹 스레드는 SessionRoom DO에서 읽는다. 세션 본문(session_message / session_part)은
// 그 객체의 SQLite에만 있고, 워커는 화면에 필요한 필드로 압축된 행을 받는다.
// 세션 소유 확인은 호출부(라우트)가 D1 레지스트리로 먼저 한다.

export function sessionRoomStub(env: AppEnv, sessionId: string): DurableObjectStub {
    return env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(`session:${sessionId}`));
}

interface RoomThread {
    messages?: RawMessageInput[];
    parts?: RawPartInput[];
}

export async function readSessionThread(
    env: AppEnv,
    sessionId: string,
): Promise<{ messages: ThreadRow[]; truncated: boolean }> {
    const response = await sessionRoomStub(env, sessionId).fetch(
        `https://session/thread?limit=${RAW_LIMIT}`,
    );
    if (!response.ok) {
        throw new Error(`session thread failed: ${response.status}`);
    }
    const data = (await response.json()) as RoomThread;
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const parts = Array.isArray(data.parts) ? data.parts : [];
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
