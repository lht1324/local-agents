import { execFile, spawn, type ChildProcess } from "node:child_process";
import { platform } from "node:os";

// 새 메시지가 적용됐을 때 "재시작할까요?" 대화상자를 띄운다.
// 알림 액션 버튼은 DE마다 지원이 달라서, 버튼이 보장되는 대화상자를 쓴다.
// (Linux: zenity → kdialog → yad → xmessage, macOS: display dialog)
//
// 질문창은 자동으로 닫지 않는다. 사용자가 자리에 없어도 기다렸다가 보여주기 위함.
// 대신 앱이 재시작/종료되면 감시하다가 창을 닫는다 (할 일이 사라졌으므로).

const DEBOUNCE_MS = 5_000;
const COOLDOWN_MS = 2 * 60_000;
const WATCH_MS = 2_000;
// 앱이 방금 시작된 경우(콜드부팅/로그인 직후)는 질문하지 않는다.
// 앱이 새로 뜨면 세션을 열 때 최신 DB를 읽으므로 재시작이 필요 없다.
const COLD_START_SEC = 120;

let timer: ReturnType<typeof setTimeout> | null = null;
let pending = false;
let promptOpen = false;
let lastPromptAt = 0;
let dialogChild: ChildProcess | null = null;
let watchTimer: ReturnType<typeof setInterval> | null = null;
let expectedApp: AppInfo | null = null;

interface AppInfo {
    pid: string;
    started: string;
    age: number | null;
}

const APP_PATTERN =
    platform() === "darwin" ? "OpenCode.app/Contents/MacOS" : "(^|/)opencode-desktop($|[[:space:]])";

// 데몬 종료 시 감시 타이머와 열린 대화상자를 정리한다.
// (정리하지 않으면 setInterval이 이벤트 루프를 잡아 프로세스가 끝나지 않는다)
export function shutdownPrompts(): void {
    stopWatch();
    if (dialogChild) {
        try {
            dialogChild.kill();
        } catch {
            // 이미 종료됨
        }
        dialogChild = null;
    }
    promptOpen = false;
}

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

// link/recover 완료 직후 OpenCode가 떠 있으면 질문 없이 재시작한다.
export function autoRestartOpenCode(): void {
    appInfo((info) => {
        if (!info) {
            console.log("auto restart skipped: app is not running");
            return;
        }
        if (promptOpen) {
            shutdownPrompts();
        }
        console.log("app restart requested (link)");
        restartApp();
    });
}

function flush(): void {
    if (!pending || promptOpen) {
        return;
    }
    pending = false;
    if (Date.now() - lastPromptAt < COOLDOWN_MS) {
        return;
    }
    promptOpen = true;
    appInfo((info) => {
        if (!info) {
            abortPrompt("app is not running");
            return;
        }
        if (info.age !== null && info.age < COLD_START_SEC) {
            abortPrompt(`app started ${info.age}s ago (cold start)`);
            return;
        }
        expectedApp = info;
        lastPromptAt = Date.now();
        startWatch();
        const text = "New messages from another PC.\nRestart OpenCode to see them?";
        if (platform() === "darwin") {
            macPrompt(text);
            return;
        }
        if (platform() === "linux") {
            linuxPrompt(text);
            return;
        }
        abortPrompt("unsupported platform");
    });
}

function abortPrompt(reason: string): void {
    stopWatch();
    dialogChild = null;
    expectedApp = null;
    promptOpen = false;
    // 실패/스킵은 쿨다운을 소모하지 않는다. 다음 턴에 다시 시도한다.
    lastPromptAt = 0;
    console.error(`prompt skipped: ${reason}`);
}

function finish(restart: boolean, source: string): void {
    if (!promptOpen) {
        return;
    }
    stopWatch();
    dialogChild = null;
    expectedApp = null;
    promptOpen = false;
    // 실제로 대화상자가 뜬 뒤에만 쿨다운을 시작한다.
    lastPromptAt = Date.now();
    if (!restart) {
        return;
    }
    console.log(`app restart requested (${source})`);
    restartApp();
}

function stopWatch(): void {
    if (watchTimer) {
        clearInterval(watchTimer);
        watchTimer = null;
    }
}

// 질문창이 열려 있는 동안에만 앱 상태를 확인한다.
// 앱이 재시작됐거나 사라졌으면 더 물을 이유가 없으므로 창을 닫는다.
function startWatch(): void {
    stopWatch();
    watchTimer = setInterval(() => {
        appInfo((now) => {
            if (!expectedApp || !promptOpen) {
                return;
            }
            if (now && now.pid === expectedApp.pid && now.started === expectedApp.started) {
                return;
            }
            const child = dialogChild;
            stopWatch();
            dialogChild = null;
            expectedApp = null;
            if (child) {
                try {
                    child.kill();
                } catch {
                    // 이미 종료됨
                }
            }
            finish(false, "app restarted");
        });
    }, WATCH_MS);
}

function appInfo(cb: (info: AppInfo | null) => void): void {
    execFile("pgrep", ["-f", APP_PATTERN], { encoding: "utf8" }, (error, stdout) => {
        if (error) {
            cb(null);
            return;
        }
        const pid = stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => /^\d+$/.test(line))
            .sort((a, b) => Number(a) - Number(b))[0];
        if (!pid) {
            cb(null);
            return;
        }
        execFile("ps", ["-o", "lstart=", "-p", pid], { encoding: "utf8" }, (startError, startedOut) => {
            if (startError) {
                cb(null);
                return;
            }
            execFile("ps", ["-o", "etime=", "-p", pid], { encoding: "utf8" }, (ageError, etimeOut) => {
                cb({
                    pid,
                    started: startedOut.trim(),
                    age: ageError ? null : parseEtime(etimeOut),
                });
            });
        });
    });
}

function parseEtime(value: string): number | null {
    const match = value.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
    if (!match) {
        return null;
    }
    const days = Number(match[1] ?? 0);
    const hours = Number(match[2] ?? 0);
    const minutes = Number(match[3]);
    const seconds = Number(match[4]);
    return days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
}

function macPrompt(text: string): void {
    const script = `display dialog ${appleString(text)} buttons {"Later","Restart"} default button "Later" with title "LocalAgents"`;
    dialogChild = execFile("osascript", ["-e", script], { encoding: "utf8" }, (error, stdout) => {
        if (error) {
            abortPrompt(`mac dialog failed: ${error.message}`);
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
                "--default-cancel",
            ],
        },
        {
            cmd: "kdialog",
            args: ["--warningyesno", text, "--title", "LocalAgents", "--yes-label", "Restart", "--no-label", "Later"],
        },
        {
            cmd: "yad",
            args: ["--question", "--title=LocalAgents", `--text=${text}`, "--button=Later:1", "--button=Restart:0"],
        },
        {
            cmd: "xmessage",
            args: ["-center", "-buttons", "Later:1,Restart:0", text],
        },
    ];
}

// 부팅 직후 데몬은 DISPLAY가 없다. user manager의 세션 환경을 읽어와 넘긴다.
function graphicalEnv(cb: (env: NodeJS.ProcessEnv | null) => void): void {
    execFile("systemctl", ["--user", "show-environment"], { encoding: "utf8" }, (error, stdout) => {
        if (error) {
            cb(null);
            return;
        }
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const line of stdout.split("\n")) {
            const index = line.indexOf("=");
            if (index <= 0) {
                continue;
            }
            const key = line.slice(0, index);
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
                env[key] = line.slice(index + 1);
            }
        }
        cb(env);
    });
}

function linuxPrompt(text: string): void {
    graphicalEnv((env) => {
        if (!env || (!env.DISPLAY && !env.WAYLAND_DISPLAY)) {
            abortPrompt("no display (graphical session not ready)");
            return;
        }
        linuxTryTool(text, 0, env);
    });
}

function linuxTryTool(text: string, index: number, env: NodeJS.ProcessEnv): void {
    const tools = linuxDialogs(text);
    if (index >= tools.length) {
        abortPrompt("no dialog tool (zenity/kdialog/yad/xmessage)");
        return;
    }
    const tool = tools[index];
    dialogChild = execFile(tool.cmd, tool.args, { encoding: "utf8", env }, (error) => {
        if (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                linuxTryTool(text, index + 1, env);
                return;
            }
            // 취소/닫힘은 0이 아닌 종료 코드로 정상 반환된다.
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
        execFile("pkill", ["-f", APP_PATTERN], () => {
            const started = Date.now();
            const wait = (): void => {
                execFile("pgrep", ["-f", APP_PATTERN], (err) => {
                    if (err) {
                        launchDesktop();
                        return;
                    }
                    if (Date.now() - started > 5_000) {
                        execFile("pkill", ["-KILL", "-f", APP_PATTERN], () => launchDesktop());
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
    // 데몬 서비스는 부팅 직후 DISPLAY/WAYLAND_DISPLAY 없이 시작될 수 있다.
    // 대화상자와 같은 방식으로 user manager의 그래픽 환경을 읽어 자식에 넘긴다.
    graphicalEnv((env) => {
        const childEnv = env ?? { ...process.env };
        try {
            const child = spawn("opencode-desktop", [], {
                detached: true,
                stdio: "ignore",
                env: childEnv,
            });
            child.on("error", (err) => {
                console.error(`app restart failed: ${err.message}`);
            });
            child.unref();
            console.log("app restarted (opencode-desktop)");
        } catch (err) {
            console.error(`app restart failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    });
}

function appleString(value: string): string {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
