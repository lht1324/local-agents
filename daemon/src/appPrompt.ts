import { execFile, spawn } from "node:child_process";
import { platform } from "node:os";

// 새 메시지가 적용됐을 때 "재시작할까요?" 대화상자를 띄운다.
// 알림 액션 버튼은 DE마다 지원이 달라서, 버튼이 보장되는 대화상자를 쓴다.
// (Linux: zenity → kdialog → yad → xmessage, macOS: display dialog)

const DEBOUNCE_MS = 5_000;
const COOLDOWN_MS = 2 * 60_000;
const DIALOG_TIMEOUT_SEC = 60;

let timer: ReturnType<typeof setTimeout> | null = null;
let pending = false;
let promptOpen = false;
let lastPromptAt = 0;

export function queueRestartPrompt(messages: number): void {
    if (messages <= 0) {
        return;
    }
    pending = true;
    if (timer) {
        clearTimeout(timer);
    }
    timer = setTimeout(flush, DEBOUNCE_MS);
}

function flush(): void {
    if (!pending || promptOpen) {
        return;
    }
    pending = false;
    const now = Date.now();
    if (now - lastPromptAt < COOLDOWN_MS) {
        return;
    }
    lastPromptAt = now;
    promptOpen = true;
    const text = "New messages from another PC.\nRestart OpenCode to see them?";
    if (platform() === "darwin") {
        macPrompt(text);
        return;
    }
    if (platform() === "linux") {
        linuxPrompt(text, 0);
        return;
    }
    promptOpen = false;
}

function finish(restart: boolean, source: string): void {
    promptOpen = false;
    if (!restart) {
        return;
    }
    console.log(`app restart requested (${source})`);
    restartApp();
}

function macPrompt(text: string): void {
    const script = `display dialog ${appleString(text)} buttons {"Later","Restart"} default button "Restart" with title "LocalAgents" giving up after ${DIALOG_TIMEOUT_SEC}`;
    execFile("osascript", ["-e", script], { encoding: "utf8" }, (error, stdout) => {
        if (error) {
            promptOpen = false;
            console.error(`prompt failed: ${error.message}`);
            return;
        }
        finish(stdout.includes("button returned:Restart"), "dialog");
    });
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
                "--ok-label=Restart",
                "--cancel-label=Later",
                `--timeout=${DIALOG_TIMEOUT_SEC}`,
            ],
        },
        {
            cmd: "kdialog",
            args: ["--warningyesno", text, "--title", "LocalAgents", "--yes-label", "Restart", "--no-label", "Later"],
        },
        {
            cmd: "yad",
            args: [
                "--question",
                "--title=LocalAgents",
                `--text=${text}`,
                "--button=Later:1",
                "--button=Restart:0",
                `--timeout=${DIALOG_TIMEOUT_SEC}`,
            ],
        },
        {
            cmd: "xmessage",
            args: ["-center", "-buttons", "Later:1,Restart:0", text],
        },
    ];
}

function linuxPrompt(text: string, index: number): void {
    const tools = linuxDialogs(text);
    if (index >= tools.length) {
        promptOpen = false;
        console.error("prompt failed: no dialog tool (zenity/kdialog/yad/xmessage)");
        return;
    }
    const tool = tools[index];
    execFile(tool.cmd, tool.args, { encoding: "utf8" }, (error) => {
        if (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                linuxPrompt(text, index + 1);
                return;
            }
            // 취소/타임아웃은 0이 아닌 종료 코드로 정상 반환된다.
            finish(false, tool.cmd);
            return;
        }
        finish(true, tool.cmd);
    });
}

function restartApp(): void {
    if (platform() === "darwin") {
        execFile("osascript", ["-e", 'tell application id "ai.opencode.desktop" to quit'], () => {
            const started = Date.now();
            const wait = (): void => {
                execFile("pgrep", ["-f", "OpenCode.app/Contents/MacOS"], (err) => {
                    if (err || Date.now() - started > 5_000) {
                        execFile("open", ["-b", "ai.opencode.desktop"], () => undefined);
                        return;
                    }
                    setTimeout(wait, 250);
                });
            };
            setTimeout(wait, 250);
        });
        return;
    }
    if (platform() === "linux") {
        // OpenCode 데스크톱(Electron) 프로세스만 종료한다. 서버 프로세스는 건드리지 않는다.
        execFile("pkill", ["-f", "/usr/lib/opencode-desktop"], () => {
            const started = Date.now();
            const wait = (): void => {
                execFile("pgrep", ["-f", "/usr/lib/opencode-desktop"], (err) => {
                    if (err) {
                        launchDesktop();
                        return;
                    }
                    if (Date.now() - started > 5_000) {
                        execFile("pkill", ["-KILL", "-f", "/usr/lib/opencode-desktop"], () => launchDesktop());
                        return;
                    }
                    setTimeout(wait, 250);
                });
            };
            setTimeout(wait, 250);
        });
    }
}

function launchDesktop(): void {
    try {
        const child = spawn("opencode-desktop", [], { detached: true, stdio: "ignore" });
        child.unref();
        console.log("app restarted (opencode-desktop)");
    } catch (err) {
        console.error(`app restart failed: ${err instanceof Error ? err.message : String(err)}`);
    }
}

function appleString(value: string): string {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
