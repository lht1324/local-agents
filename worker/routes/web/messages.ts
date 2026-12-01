import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "../../../lib/neon/client";
import { cloudTabs, commands, devices, sessionsMeta } from "../../../lib/neon/schema";
import { readSessionThread, sessionThreadVersion } from "../../utils/sessionThread";
import type { AppEnv } from "../../../lib/env";
import type { AuthVariables } from "../../middleware/auth";
import { getBaseResponse } from "../../utils/getBaseResponse";

// 상세 화면 5초 폴링: 스레드 + presence + 마지막 명령 결과
const messages = new Hono<{ Bindings: AppEnv; Variables: AuthVariables }>();

messages.get("/", async (c) => {
    const userId = c.get("userId");
    const tabId = c.req.query("tabId");
    if (!tabId) {
        return getBaseResponse({ success: false, status: 400, error: "tabId is required" });
    }
    const db = getDb();
    // 원천은 raw(session_message / session_part). 최신 화면 행 200개까지만.
    // 변경이 없으면 행 데이터를 읽지 않는다 (폴링 비용 절감).
    const previousVersion = c.req.query("version") ?? null;
    const version = await sessionThreadVersion(userId, tabId);
    const unchanged = previousVersion !== null && previousVersion === version;
    const thread = unchanged
        ? { messages: [], truncated: false }
        : await readSessionThread(userId, tabId);

    const seen = await db
        .select({ lastSeenAt: devices.lastSeenAt, lastSyncAt: sessionsMeta.lastSyncAt })
        .from(devices)
        .innerJoin(cloudTabs, eq(cloudTabs.deviceId, devices.id))
        .innerJoin(sessionsMeta, eq(sessionsMeta.id, cloudTabs.id))
        .where(and(eq(cloudTabs.id, tabId), eq(cloudTabs.userId, userId)))
        .limit(1);

    const lastCmd = await db
        .select({ type: commands.type, status: commands.status, result: commands.result, createdAt: commands.createdAt })
        .from(commands)
        .where(and(eq(commands.tabId, tabId), eq(commands.userId, userId)))
        .orderBy(desc(commands.createdAt))
        .limit(1);

    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            messages: thread.messages,
            truncated: thread.truncated,
            version,
            unchanged,
            deviceLastSeenAt: seen[0]?.lastSeenAt?.toISOString() ?? null,
            lastSyncAt: seen[0]?.lastSyncAt?.toISOString() ?? null,
            lastCommand: lastCmd[0]
                ? {
                      type: lastCmd[0].type,
                      status: lastCmd[0].status,
                      result: lastCmd[0].result,
                      createdAt: lastCmd[0].createdAt?.toISOString() ?? null,
                  }
                : null,
        },
    });
});

export default messages;
