import { getFetch } from "./baseFetch";
import { readBaseResponse } from "./readBaseResponse";
import type { MessageRow } from "./sessionsClientAPI";

export interface ThreadPayload {
    messages: MessageRow[];
    // 화면 행 200개 상한에 걸렸거나 더 이전 메시지가 있으면 true.
    truncated: boolean;
    // 마지막 변경 버전. 다음 폴링에 그대로 돌려주면 바뀐 게 없을 때 행을 안 읽는다.
    version: string;
    unchanged?: boolean;
    deviceLastSeenAt: string | null;
    lastSyncAt: string | null;
    lastCommand: { type: string; status: string; result: string | null; createdAt: string | null } | null;
}

// 서버 파라미터는 아직 tabId지만 화면 용어는 session이다 (파라미터 개명은 별도 작업).
export const messagesClientAPI = {
    async getMessagesBySessionId(sessionId: string, version?: string | null): Promise<ThreadPayload | null> {
        const qs = new URLSearchParams({ tabId: sessionId });
        if (version) {
            qs.set("version", version);
        }
        return readBaseResponse<ThreadPayload>(await getFetch(`/api/web/messages?${qs.toString()}`));
    },
};
