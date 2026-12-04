import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { envSuffix, stateDir } from "./device";

// 새 메시지가 로컬에 적용됐을 때 띄우는 시스템 알림.
// 이벤트마다 띄우면 도배되므로 5초 모았다가 1회, 같은 알림은 교체한다.

const DEBOUNCE_MS = 5_000;
// macOS는 표준 알림을 교체할 수 없어 같은 알림을 2분에 한 번만 띄운다.
const MAC_COOLDOWN_MS = 120_000;

let timer: ReturnType<typeof setTimeout> | null = null;
let pendingSessions = new Set<string>();
let pendingMessages = 0;
let lastShownAt = 0;
// Linux는 항상 알림 하나만 유지한다. 새 알림 전에 이 id를 닫는다.
let linuxNoticeId: string | null = null;

// 데몬이 재시작돼도 이전 알림을 닫을 수 있게 마지막 id를 남긴다.
function noticeIdPath(): string {
    return join(stateDir(), `notice${envSuffix()}.id`);
}

function readNoticeId(): string | null {
    try {
        const value = readFileSync(noticeIdPath(), "utf8").trim();
        return /^\d+$/.test(value) ? value : null;
    } catch {
        return null;
    }
}

function writeNoticeId(id: string): void {
    try {
        writeFileSync(noticeIdPath(), id, { mode: 0o600 });
    } catch {
        // 다음 알림이 다시 시도한다.
    }
}

export function queueNotice(sessionId: string, messages: number): void {
    if (messages <= 0) {
        return;
    }
    pendingSessions.add(sessionId);
    pendingMessages += messages;
    if (timer) {
        clearTimeout(timer);
    }
    timer = setTimeout(flushNotice, DEBOUNCE_MS);
}

function flushNotice(): void {
    const messages = pendingMessages;
    if (messages === 0) {
        return;
    }
    const sessions = pendingSessions.size;
    pendingSessions = new Set();
    pendingMessages = 0;

    const now = Date.now();
    if (platform() === "darwin" && now - lastShownAt < MAC_COOLDOWN_MS) {
        return;
    }
    lastShownAt = now;
    show("New messages", `${sessions} session${sessions === 1 ? "" : "s"} · ${messages} message${messages === 1 ? "" : "s"} — reopen the session`);
}

// 알림 표시 결과를 로그에 남긴다. 실패해도 동기화에는 영향이 없다.
function logResult(error: Error | null, stderr: string): void {
    if (error) {
        console.error(`notice failed: ${error.message}${stderr.trim() ? ` / ${stderr.trim()}` : ""}`);
        return;
    }
    console.log("notice shown");
}

function show(title: string, body: string): void {
    try {
        if (platform() === "darwin") {
            execFile(
                "osascript",
                ["-e", `display notification ${appleString(body)} with title ${appleString(title)}`],
                { encoding: "utf8" },
                (error, _stdout, stderr) => logResult(error, stderr),
            );
            return;
        }
        if (platform() === "linux") {
            linuxShow(title, body);
        }
    } catch (err) {
        console.error(`notice failed: ${err instanceof Error ? err.message : String(err)}`);
    }
}

// Linux: 이전 알림을 CloseNotification으로 내린 뒤 새로 고정한다 (expire_timeout=0).
// 항상 하나만 남고, 사용자가 이미 닫았어도 다음 알림은 다시 뜬다.
function linuxShow(title: string, body: string): void {
    if (linuxNoticeId === null) {
        linuxNoticeId = readNoticeId();
    }
    if (linuxNoticeId !== null) {
        const id = linuxNoticeId;
        linuxNoticeId = null;
        execFile(
            "gdbus",
            [
                "call",
                "--session",
                "--dest",
                "org.freedesktop.Notifications",
                "--object-path",
                "/org/freedesktop/Notifications",
                "--method",
                "org.freedesktop.Notifications.CloseNotification",
                id,
            ],
            { encoding: "utf8" },
            () => undefined,
        );
    }
    execFile(
        "gdbus",
        [
            "call",
            "--session",
            "--dest",
            "org.freedesktop.Notifications",
            "--object-path",
            "/org/freedesktop/Notifications",
            "--method",
            "org.freedesktop.Notifications.Notify",
            "LocalAgents",
            "0",
            "",
            title,
            body,
            "[]",
            "{}",
            "0",
        ],
        { encoding: "utf8" },
        (error, stdout, stderr) => {
            if (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                    // gdbus가 없는 배포판은 notify-send로 폴백. 지속만 되고 교체는 보장 안 됨.
                    execFile(
                        "notify-send",
                        ["-a", "LocalAgents", "-t", "0", title, body],
                        { encoding: "utf8" },
                        (fallbackError, _fallbackOut, fallbackStderr) => logResult(fallbackError, fallbackStderr),
                    );
                    return;
                }
                logResult(error, stderr);
                return;
            }
            const match = stdout.match(/uint32\s+(\d+)/);
            if (match) {
                linuxNoticeId = match[1];
                writeNoticeId(match[1]);
            }
            console.log("notice shown");
        },
    );
}

function appleString(value: string): string {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
