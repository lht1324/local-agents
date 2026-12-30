import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { baseUrl } from "./device";

// 상주 데몬을 OS 사용자 서비스로 등록한다. sudo가 필요 없다.
// npx로 실행하면 패키지가 임시 캐시(~/.npm/_npx/<hash>)에 있어 언제 사라질지 모른다.
// 그래서 실행 파일을 안정된 경로로 복사한 뒤 그 경로를 서비스가 가리키게 한다.

// 환경마다 서비스가 따로 있어야 dev와 prod가 충돌하지 않는다.
// 실행 경로로 환경을 판정한다 (device.ts:baseUrl 과 같은 규칙).
const BASE_URL = baseUrl();
const IS_DEV = BASE_URL !== "https://localagents.link";
const ENV_SUFFIX = IS_DEV ? "-dev" : "";
const UNIT = `localagents${ENV_SUFFIX}.service`;
const MAC_LABEL = IS_DEV ? "link.localagents.dev.daemon" : "link.localagents.daemon";
const APP_NAME = `localagents${ENV_SUFFIX}`;
// OpenCode가 읽는 플러그인. 이 파일이 있어야 이벤트 기반 즉시 동기화가 동작한다.
const PLUGIN_FILE = "localagents-sync.js";

export interface ServiceResult {
    ok: boolean;
    message: string;
}

function appDir(): string {
    return join(homedir(), ".local", "share", APP_NAME, "app");
}

function shimPath(): string {
    return join(homedir(), ".local", "bin", APP_NAME);
}

function unitPath(): string {
    return join(homedir(), ".config", "systemd", "user", UNIT);
}

function plistPath(): string {
    return join(homedir(), "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
}

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
    try {
        const out = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return { ok: true, out };
    } catch (error) {
        const err = error as { stdout?: string; stderr?: string; message?: string };
        return { ok: false, out: (err.stderr ?? err.stdout ?? err.message ?? "").toString().trim() };
    }
}

function runtimeDependencies(pkg: Record<string, unknown>): string[] {
    const deps = pkg.dependencies;
    if (!deps || typeof deps !== "object") {
        return [];
    }
    return Object.keys(deps as Record<string, unknown>);
}

// 설치본은 node_modules를 함께 복사하지 않으므로 런타임 의존성만 따로 복사한다.
function copyRuntimeDependencies(sourceRoot: string, target: string): void {
    const pkgPath = join(sourceRoot, "package.json");
    if (!existsSync(pkgPath)) {
        return;
    }
    let rootPkg: Record<string, unknown>;
    try {
        rootPkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    } catch {
        return;
    }
    const queue = runtimeDependencies(rootPkg);
    if (queue.length === 0) {
        return;
    }
    const sourceModules = join(sourceRoot, "node_modules");
    if (!existsSync(sourceModules)) {
        throw new Error("runtime dependencies are missing; run npm install first");
    }
    const targetModules = join(target, "node_modules");
    rmSync(targetModules, { recursive: true, force: true });
    const seen = new Set<string>();
    while (queue.length > 0) {
        const name = queue.shift();
        if (!name || seen.has(name)) {
            continue;
        }
        seen.add(name);
        const from = join(sourceModules, name);
        if (!existsSync(from)) {
            throw new Error(`runtime dependency is missing: ${name}`);
        }
        const to = join(targetModules, name);
        mkdirSync(dirname(to), { recursive: true });
        cpSync(from, to, { recursive: true });
        const depPkgPath = join(from, "package.json");
        if (!existsSync(depPkgPath)) {
            continue;
        }
        try {
            const depPkg = JSON.parse(readFileSync(depPkgPath, "utf8")) as Record<string, unknown>;
            queue.push(...runtimeDependencies(depPkg));
            const optional = depPkg.optionalDependencies;
            if (optional && typeof optional === "object") {
                queue.push(...Object.keys(optional as Record<string, unknown>));
            }
        } catch {
            // 의존성 package.json을 읽지 못하면 그 이상은 따라가지 않는다.
        }
    }
}

// 지금 실행 중인 dist 디렉토리를 안정 경로로 복사한다.
function copyPayload(): string {
    // npx는 node_modules/.bin의 심볼릭 링크로 실행하므로 process.argv[1]의 dirname에는
    // index.js가 없다. __dirname은 항상 실제 dist 디렉토리를 가리킨다.
    const source = __dirname;
    const target = appDir();
    if (!source || !existsSync(join(source, "index.js"))) {
        throw new Error("cannot locate the daemon files to install");
    }
    if (source === join(target, "dist")) {
        // 이미 안정 경로에서 실행 중 (서비스가 이 경로로 돌고 있다).
        return target;
    }
    const sourceRoot = dirname(source);
    mkdirSync(target, { recursive: true });
    rmSync(join(target, "dist"), { recursive: true, force: true });
    cpSync(source, join(target, "dist"), { recursive: true });
    const pkg = join(sourceRoot, "package.json");
    if (existsSync(pkg)) {
        cpSync(pkg, join(target, "package.json"));
    }
    copyRuntimeDependencies(sourceRoot, target);
    const plugin = join(sourceRoot, "plugin");
    if (existsSync(plugin)) {
        rmSync(join(target, "plugin"), { recursive: true, force: true });
        cpSync(plugin, join(target, "plugin"), { recursive: true });
    }
    return target;
}

// OpenCode 플러그인을 사용자 설정 디렉터리에 복사한다.
// OpenCode가 설치되어 있지 않으면(설정 디렉터리 없음) 조용히 건너뛴다.
export function installPlugin(): ServiceResult {
    const configDir = join(homedir(), ".config", "opencode");
    if (!existsSync(configDir)) {
        return { ok: true, message: "opencode not detected; plugin skipped" };
    }
    const destination = join(configDir, "plugins", PLUGIN_FILE);
    const source = [join(appDir(), "plugin", PLUGIN_FILE), join(__dirname, "..", "plugin", PLUGIN_FILE)].find((p) =>
        existsSync(p),
    );
    if (!source) {
        return { ok: false, message: "plugin file not found in the installed files" };
    }
    const next = readFileSync(source, "utf8");
    if (existsSync(destination) && readFileSync(destination, "utf8") === next) {
        return { ok: true, message: "opencode plugin already installed" };
    }
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, next);
    return { ok: true, message: "opencode plugin installed" };
}

// 우리가 설치한 플러그인만 지운다 (다른 플러그인 보존).
function removePlugin(): void {
    const destination = join(homedir(), ".config", "opencode", "plugins", PLUGIN_FILE);
    try {
        if (!existsSync(destination)) {
            return;
        }
        const content = readFileSync(destination, "utf8");
        if (content.includes("localagents") && content.includes("spool")) {
            rmSync(destination, { force: true });
        }
    } catch {
        // 무시
    }
}

function writeShim(): void {
    const bin = shimPath();
    const desired = `#!/bin/sh\nexec "${process.execPath}" "${join(appDir(), "dist", "index.js")}" "$@"\n`;
    if (existsSync(bin)) {
        const current = readFileSync(bin, "utf8");
        if (current === desired) {
            return;
        }
        // 살아 있는 다른 설치(개발 중인 repo 등)가 가리키는 shim이면 보존한다.
        // 반대로 대상 경로가 사라진 낡은 shim(과거 설치 잔재)은 교체해야 한다.
        // 그대로 두면 `localagents` 명령이 존재하지 않는 파일을 실행해 실패한다.
        const target = /"([^"]*dist[\\/]index\.js)"/.exec(current);
        if (target && existsSync(target[1])) {
            return;
        }
    }
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, desired);
    chmodSync(bin, 0o755);
}

// shim 디렉토리가 PATH에 없으면 `localagents push`가 "command not found"가 된다.
// 유저에게 설정을 떠넘기지 않고 셸 프로필에 한 줄 추가한다 (표식이 있어 중복 추가는 안 된다).
const PATH_MARKER = "# localagents";

function rcPath(): { file: string; fish: boolean } {
    const home = homedir();
    const shell = process.env.SHELL ?? "";
    if (shell.endsWith("zsh")) {
        return { file: join(home, ".zshrc"), fish: false };
    }
    if (shell.endsWith("fish")) {
        return { file: join(home, ".config", "fish", "config.fish"), fish: true };
    }
    if (shell.endsWith("bash")) {
        const profile = join(home, ".bash_profile");
        if (platform() === "darwin" && existsSync(profile)) {
            return { file: profile, fish: false };
        }
        return { file: join(home, ".bashrc"), fish: false };
    }
    return { file: join(home, ".profile"), fish: false };
}

export function ensureShellPath(): string | null {
    const dir = dirname(shimPath());
    if ((process.env.PATH ?? "").split(":").includes(dir)) {
        return null;
    }
    const { file, fish } = rcPath();
    try {
        mkdirSync(dirname(file), { recursive: true });
        const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
        if (existing.includes(PATH_MARKER)) {
            return `PATH already configured in ${file} (open a new terminal to use the short commands)`;
        }
        const block = fish
            ? `\n${PATH_MARKER}\nfish_add_path "${dir}"\n`
            : `\n${PATH_MARKER}\nexport PATH="${dir}:$PATH"\n`;
        appendFileSync(file, block);
        return `added ${dir} to PATH in ${file} (open a new terminal to use the short commands)`;
    } catch {
        return `add to your shell profile to use the short commands: export PATH="${dir}:$PATH"`;
    }
}

export function removeShellPath(): void {
    const dir = dirname(shimPath());
    const { file, fish } = rcPath();
    if (!existsSync(file)) {
        return;
    }
    try {
        const text = readFileSync(file, "utf8");
        if (!text.includes(PATH_MARKER)) {
            return;
        }
        const block = fish
            ? `${PATH_MARKER}\nfish_add_path "${dir}"\n`
            : `${PATH_MARKER}\nexport PATH="${dir}:$PATH"\n`;
        const cleaned = text.split(block).join("").replace(/\n{3,}/g, "\n\n");
        writeFileSync(file, cleaned);
    } catch {
        // 무시
    }
}

function systemdUnit(): string {
    // EnvironmentFile은 앞에 '-'를 붙여 없어도 실패하지 않게 한다.
    return `[Unit]
Description=localagents resident daemon (${IS_DEV ? "dev" : "prod"})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="${shimPath()}" run
Environment=LOCALAGENTS_BASE_URL=${BASE_URL}
EnvironmentFile=-%h/.config/localagents/env
KillMode=process
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`;
}

function launchAgentPlist(): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>${MAC_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${shimPath()}</string>
        <string>run</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>LOCALAGENTS_BASE_URL</key><string>${BASE_URL}</string>
    </dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>${join(homedir(), ".local", "state", APP_NAME, "daemon.log")}</string>
    <key>StandardErrorPath</key><string>${join(homedir(), ".local", "state", APP_NAME, "daemon.log")}</string>
</dict>
</plist>
`;
}

export function installService(): ServiceResult {
    const os = platform();
    if (os !== "linux" && os !== "darwin") {
        return { ok: false, message: `background service is not supported on ${os} yet` };
    }
    try {
        copyPayload();
        writeShim();
        installPlugin();
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }

    if (os === "darwin") {
        const dir = dirname(plistPath());
        mkdirSync(dir, { recursive: true });
        mkdirSync(join(homedir(), ".local", "state", APP_NAME), { recursive: true });
        writeFileSync(plistPath(), launchAgentPlist());
        const uid = typeof process.getuid === "function" ? process.getuid() : 501;
        run("launchctl", ["bootout", `gui/${uid}/${MAC_LABEL}`]);
        // bootout 직후 bootstrap은 launchd가 라벨을 아직 놓지 않아 EIO(5)로 실패할 수 있다.
        // 이전 프로세스 정리까지 시간이 걸릴 수 있어 넉넉히 재시도한다.
        let loaded = run("launchctl", ["bootstrap", `gui/${uid}`, plistPath()]);
        for (let attempt = 0; !loaded.ok && attempt < 10; attempt += 1) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
            loaded = run("launchctl", ["bootstrap", `gui/${uid}`, plistPath()]);
        }
        if (!loaded.ok) {
            return { ok: false, message: `launchctl bootstrap failed: ${loaded.out}` };
        }
        const hint = ensureShellPath();
        return { ok: true, message: `background service installed (launchd${IS_DEV ? ", dev" : ""})${hint ? `. ${hint}` : ""}` };
    }

    mkdirSync(dirname(unitPath()), { recursive: true });
    writeFileSync(unitPath(), systemdUnit());
    const reload = run("systemctl", ["--user", "daemon-reload"]);
    if (!reload.ok) {
        return { ok: false, message: `systemctl --user daemon-reload failed: ${reload.out}` };
    }
    const enabled = run("systemctl", ["--user", "enable", "--now", UNIT]);
    if (!enabled.ok) {
        return { ok: false, message: `systemctl --user enable failed: ${enabled.out}` };
    }
    const hint = ensureShellPath();
    return { ok: true, message: `background service installed (systemd user${IS_DEV ? ", dev" : ""})${hint ? `. ${hint}` : ""}` };
}

// 로그아웃용. 유닛은 남겨두고 프로세스만 멈춘다 (재로그인하면 다시 켜진다).
export function stopService(): ServiceResult {
    const os = platform();
    if (os === "darwin") {
        const uid = typeof process.getuid === "function" ? process.getuid() : 501;
        run("launchctl", ["bootout", `gui/${uid}/${MAC_LABEL}`]);
        return { ok: true, message: "background service stopped" };
    }
    if (os === "linux") {
        const res = run("systemctl", ["--user", "stop", UNIT]);
        return { ok: res.ok, message: res.ok ? "background service stopped" : res.out };
    }
    return { ok: true, message: "no background service to stop" };
}

// uninstall용. 서비스·복사본·실행 shim을 모두 제거한다.
export function uninstallService(): ServiceResult {
    const os = platform();
    if (os === "darwin") {
        const uid = typeof process.getuid === "function" ? process.getuid() : 501;
        run("launchctl", ["bootout", `gui/${uid}/${MAC_LABEL}`]);
        rmSync(plistPath(), { force: true });
    } else if (os === "linux") {
        run("systemctl", ["--user", "stop", UNIT]);
        run("systemctl", ["--user", "disable", UNIT]);
        rmSync(unitPath(), { force: true });
        run("systemctl", ["--user", "daemon-reload"]);
    }

    // shim이 우리가 만든 것일 때만 지운다 (다른 설치 방식과 충돌 방지).
    try {
        const bin = shimPath();
        if (existsSync(bin) && readFileSync(bin, "utf8").includes(join(appDir(), "dist", "index.js"))) {
            rmSync(bin, { force: true });
        }
    } catch {
        // 무시
    }
    // 플러그인과 PATH 블록은 dev/prod가 공유한다. prod 제거 때만 정리한다.
    if (!IS_DEV) {
        removePlugin();
        removeShellPath();
    }
    rmSync(appDir(), { recursive: true, force: true });
    return { ok: true, message: "background service and installed files removed" };
}

// 이 환경(dev/prod)의 상주 서비스가 살아 있는지.
export function isServiceActive(): boolean {
    const os = platform();
    if (os === "darwin") {
        const uid = typeof process.getuid === "function" ? process.getuid() : 501;
        return run("launchctl", ["print", `gui/${uid}/${MAC_LABEL}`]).ok;
    }
    if (os === "linux") {
        const res = run("systemctl", ["--user", "is-active", UNIT]);
        return res.ok && res.out.trim() === "active";
    }
    return false;
}

// 상주 서비스가 없으면 설치해서 켠다. share/link가 "이제부터 자동"을 보장한다.
export function ensureService(): ServiceResult {
    if (isServiceActive()) {
        return { ok: true, message: `background sync already running (${IS_DEV ? "dev" : "prod"})` };
    }
    return installService();
}
