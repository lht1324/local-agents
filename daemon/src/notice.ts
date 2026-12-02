import { execFile } from "node:child_process";
import { platform } from "node:os";

// 새 메시지가 로컬에 적용됐을 때 띄우는 시스템 알림.
// 이벤트마다 띄우면 도배되므로 5초 모았다가 1회, 같은 알림은 교체한다.

const REPLACE_ID = "4242";
const DEBOUNCE_MS = 5_000;
// macOS는 표준 알림을 교체할 수 없어 같은 알림을 2분에 한 번만 띄운다.
const MAC_COOLDOWN_MS = 120_000;

let timer: ReturnType<typeof setTimeout> | null = null;
let pendingSessions = new Set<string>();
let pendingMessages = 0;
let lastShownAt = 0;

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
                (error, _stdout, stderr) => logResult(error, stderr),
            );
            return;
        }
        if (platform() === "linux") {
            // -a: 알림에 표시될 앱 이름. -r: 같은 id의 알림을 교체한다 (쌓이지 않음).
            execFile(
                "notify-send",
                ["-a", "LocalAgents", "-r", REPLACE_ID, title, body],
                (error, _stdout, stderr) => logResult(error, stderr),
            );
        }
    } catch (err) {
        console.error(`notice failed: ${err instanceof Error ? err.message : String(err)}`);
    }
}

function appleString(value: string): string {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
