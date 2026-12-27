import { Hono } from "hono";
import { checkBillingGate } from "../../../lib/billing";
import { d1First } from "../../../lib/d1/client";
import type { AppEnv } from "../../../lib/env";
import type { AuthVariables } from "../../middleware/auth";
import { getBaseResponse } from "../../utils/getBaseResponse";
import { readSessionThread, sessionThreadVersion } from "../../utils/sessionThread";

// 상세 화면 5초 폴링: 스레드 + presence + 마지막 명령 결과
// 스레드는 SessionRoom DO, presence/명령은 D1 레지스트리.
const messages = new Hono<{ Bindings: AppEnv; Variables: AuthVariables }>();

messages.get("/", async (c) => {
    const userId = c.get("userId");
    const gate = await checkBillingGate(userId);
    if (!gate.allowed) {
        return getBaseResponse({ success: false, status: 403, error: "trial_ended" });
    }
    const tabId = c.req.query("tabId");
    if (!tabId) {
        return getBaseResponse({ success: false, status: 400, error: "tabId is required" });
    }

    // 소유 확인 + presence. 남의 세션 본문을 DO에서 읽지 않도록 먼저 막는다.
    const meta = await d1First<{
        lastSyncAt: number | null;
        deviceLastSeenAt: number | null;
        encryptionMode: string | null;
    }>(
        `SELECT m.last_sync_at AS lastSyncAt, d.last_seen_at AS deviceLastSeenAt,
                s.encryption_mode AS encryptionMode
         FROM sessions_meta m
         LEFT JOIN devices d ON d.id = m.device_id
         LEFT JOIN session_share s ON s.session_id = m.id AND s.user_id = m.user_id
         WHERE m.id = ? AND m.user_id = ?
         LIMIT 1`,
        tabId,
        userId,
    );
    if (!meta || meta.encryptionMode === "private") {
        return getBaseResponse({ success: false, status: 404, error: "session not found" });
    }

    // 변경이 없으면 행 데이터를 읽지 않는다 (폴링 비용 절감).
    const previousVersion = c.req.query("version") ?? null;
    const version = await sessionThreadVersion(c.env, tabId);
    const unchanged = previousVersion !== null && previousVersion === version;
    const thread = unchanged
        ? { messages: [], truncated: false }
        : await readSessionThread(c.env, userId, tabId);

    const lastCmd = await d1First<{
        type: string;
        status: string;
        result: string | null;
        createdAt: number;
    }>(
        `SELECT type, status, result, created_at AS createdAt
         FROM commands
         WHERE tab_id = ? AND user_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
        tabId,
        userId,
    );

    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            messages: thread.messages,
            truncated: thread.truncated,
            version,
            unchanged,
            deviceLastSeenAt: meta.deviceLastSeenAt ? new Date(meta.deviceLastSeenAt).toISOString() : null,
            lastSyncAt: meta.lastSyncAt ? new Date(meta.lastSyncAt).toISOString() : null,
            lastCommand: lastCmd
                ? {
                      type: lastCmd.type,
                      status: lastCmd.status,
                      result: lastCmd.result,
                      createdAt: lastCmd.createdAt ? new Date(lastCmd.createdAt).toISOString() : null,
                  }
                : null,
        },
    });
});

export default messages;
