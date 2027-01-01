import { execFile, type ChildProcess } from "node:child_process";
import { platform } from "node:os";
import {
    approveLinkRequest,
    cancelLinkRequest,
    getMyDeviceKeyStatus,
    linkRequestSas,
    listPendingLinkRequests,
    type LinkRequestRow,
} from "./e2eeOps";

// 새 PC 링크 승인 요청을 OS 대화상자로 띄운다.
// 재시작 질문창(appPrompt.ts)과 상태·프로세스를 공유하지 않는다.
// 기본 버튼은 Cancel이고, 다른 기기에서 해결되면 열린 창을 닫는다.

interface DialogState {
    child: ChildProcess | null;
    closed: boolean;
}

const active = new Map<string, DialogState>();
let polling = false;
let stopped = false;

export function shutdownLinkPrompts(): void {
    stopped = true;
    for (const state of active.values()) {
        state.closed = true;
        if (state.child) {
            try {
                state.child.kill();
            } catch {
                // 이미 종료됨
            }
        }
    }
    active.clear();
}

export async function pollLinkPrompts(): Promise<void> {
    if (stopped || polling) {
        return;
    }
    polling = true;
    try {
        const requests = await listPendingLinkRequests();
        if (requests.length === 0) {
            for (const [requestId, state] of active) {
                state.closed = true;
                if (state.child) {
                    try {
                        state.child.kill();
                    } catch {
                        // 이미 종료됨
                    }
                }
                active.delete(requestId);
            }
            return;
        }
        const status = await getMyDeviceKeyStatus();
        if (status !== "active") {
            return;
        }
        const pendingIds = new Set(requests.map((request) => request.requestId));
        for (const [requestId, state] of active) {
            if (!pendingIds.has(requestId)) {
                state.closed = true;
                if (state.child) {
                    try {
                        state.child.kill();
                    } catch {
                        // 이미 종료됨
                    }
                }
                active.delete(requestId);
            }
        }
        for (const request of requests) {
            if (!active.has(request.requestId)) {
                openPrompt(request);
            }
        }
    } catch {
        // 다음 폴링/WS 이벤트에서 다시 시도한다.
    } finally {
        polling = false;
    }
}

function promptText(request: LinkRequestRow): string {
    return [
        `A new PC wants to access your Private sessions: ${request.newDeviceId.slice(0, 8)}`,
        "",
        "Verify this code matches on the new PC:",
        `    ${linkRequestSas(request)}`,
        "",
        "Approve this PC?",
    ].join("\n");
}

function finish(state: DialogState, request: LinkRequestRow, approved: boolean, closedByWatcher: boolean): void {
    if (state.closed || closedByWatcher) {
        return;
    }
    state.closed = true;
    active.delete(request.requestId);
    if (approved) {
        void approveLinkRequest(request)
            .then((result) => {
                console.log(
                    `approved PC ${request.newDeviceId.slice(0, 8)} (${result.envelopedSessions} sessions, roster v${result.rosterVersion})`,
                );
            })
            .catch((error: unknown) => {
                console.error(`link approval failed: ${error instanceof Error ? error.message : String(error)}`);
            });
    } else {
        void cancelLinkRequest(request.requestId).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            if (/\b409\b/.test(message) || message.includes("request is not pending")) {
                return;
            }
            console.error(`link cancel failed: ${message}`);
        });
    }
}

function openPrompt(request: LinkRequestRow): void {
    const state: DialogState = { child: null, closed: false };
    active.set(request.requestId, state);
    const text = promptText(request);
    const os = platform();
    if (os === "darwin") {
        const script = `display dialog ${appleString(text)} buttons {"Cancel","Approve"} default button "Cancel" with title "LocalAgents"`;
        const child = execFile("osascript", ["-e", script], { encoding: "utf8" }, (error, stdout) => {
            if (state.closed) {
                return;
            }
            if (error) {
                finish(state, request, false, true);
                active.delete(request.requestId);
                return;
            }
            finish(state, request, stdout.includes("button returned:Approve"), false);
        });
        state.child = child;
        return;
    }
    if (os === "linux") {
        graphicalEnv((env) => {
            if (state.closed) {
                return;
            }
            if (!env || (!env.DISPLAY && !env.WAYLAND_DISPLAY)) {
                active.delete(request.requestId);
                return;
            }
            tryLinuxTool(state, request, text, 0, env);
        });
    }
}

interface DialogTool {
    cmd: string;
    args: string[];
}

function linuxDialogs(text: string): DialogTool[] {
    return [
        {
            cmd: "zenity",
            args: [
                "--question",
                "--title=LocalAgents",
                `--text=${text}`,
                "--ok-label=Approve",
                "--cancel-label=Cancel",
                "--default-cancel",
            ],
        },
        {
            cmd: "kdialog",
            args: ["--warningyesno", text, "--title", "LocalAgents", "--yes-label", "Approve", "--no-label", "Cancel"],
        },
        {
            cmd: "yad",
            args: ["--question", "--title=LocalAgents", `--text=${text}`, "--button=Cancel:1", "--button=Approve:0"],
        },
        {
            cmd: "xmessage",
            args: ["-center", "-buttons", "Cancel:1,Approve:0", text],
        },
    ];
}

function tryLinuxTool(
    state: DialogState,
    request: LinkRequestRow,
    text: string,
    index: number,
    env: NodeJS.ProcessEnv,
): void {
    if (state.closed) {
        return;
    }
    const tools = linuxDialogs(text);
    if (index >= tools.length) {
        active.delete(request.requestId);
        return;
    }
    const tool = tools[index];
    const child = execFile(tool.cmd, tool.args, { encoding: "utf8", env }, (error) => {
        if (state.closed) {
            return;
        }
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
            tryLinuxTool(state, request, text, index + 1, env);
            return;
        }
        finish(state, request, !error, false);
    });
    state.child = child;
}

function graphicalEnv(cb: (env: NodeJS.ProcessEnv | null) => void): void {
    execFile("systemctl", ["--user", "show-environment"], { encoding: "utf8" }, (error, stdout) => {
        if (error) {
            cb(null);
            return;
        }
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const line of stdout.split("\n")) {
            const separator = line.indexOf("=");
            if (separator <= 0) {
                continue;
            }
            const key = line.slice(0, separator);
            if (
                key === "DISPLAY" ||
                key === "WAYLAND_DISPLAY" ||
                key === "XAUTHORITY" ||
                key === "DBUS_SESSION_BUS_ADDRESS" ||
                key === "XDG_RUNTIME_DIR" ||
                key === "XDG_SESSION_TYPE" ||
                key === "XDG_CURRENT_DESKTOP" ||
                key === "XDG_SESSION_DESKTOP"
            ) {
                env[key] = line.slice(separator + 1);
            }
        }
        cb(env);
    });
}

function appleString(value: string): string {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
