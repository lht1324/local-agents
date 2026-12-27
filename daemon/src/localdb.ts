import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { openSqlite, type SqliteDatabase } from "./sqlite";
import type { ServerMessage } from "./types";
import { pkgFlavor, toV1, toV2, v1MessageProblems, v1PartProblems } from "./convert";

export function dbPath(): string | null {
    // 설치 방식마다 다르다. 둘 다 찔러본다 (이 Mac은 XDG 쪽에 있음).
    const candidates = [
        join(homedir(), ".local", "share", "opencode", "opencode.db"),
        join(homedir(), "Library", "Application Support", "opencode", "opencode.db"),
    ];
    for (const path of candidates) {
        if (existsSync(path)) {
            return path;
        }
    }
    return null;
}

function toMessage(row: { id: string; type: string; createdAt: number | null; data: string }): ServerMessage | null {
    let d: Record<string, unknown>;
    try {
        d = JSON.parse(row.data) as Record<string, unknown>;
    } catch {
        return null;
    }
    const time = typeof row.createdAt === "number" ? { created: row.createdAt } : undefined;
    if (row.type === "user") {
        const meta = (d.metadata ?? {}) as Record<string, unknown>;
        // user 본문 위치가 2가지다: 신형 metadata.displayText, 구형 최상위 text.
        // 구형을 놓치면 본문이 빈 문자열로 업로드된다 (실DB 기준 구형이 더 많다).
        const text =
            typeof meta.displayText === "string"
                ? meta.displayText
                : typeof d.text === "string"
                  ? d.text
                  : "";
        return {
            id: row.id,
            type: "user",
            time,
            text,
            files: Array.isArray(meta.attachments) ? (meta.attachments as { name?: string; mime?: string }[]) : [],
        } as ServerMessage;
    }
    if (row.type === "assistant") {
        return {
            id: row.id,
            type: "assistant",
            time,
            content: Array.isArray(d.content) ? (d.content as ServerMessage["content"]) : [],
        };
    }
    if (row.type === "compaction") {
        return { id: row.id, type: "compaction", time, summary: typeof d.summary === "string" ? d.summary : "" };
    }
    return null;
}

// 로컬 탭 역할별 누적 합계. 목록 새개수 표시용. v1은 data JSON role을 센다.
export function localRoleCounts(sessionID: string): { user: number; ai: number } {
    const path = dbPath();
    if (!path) {
        return { user: 0, ai: 0 };
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const probe = db.prepare("SELECT COUNT(*) AS n FROM session_message").get() as { n: number };
        if (probe.n > 0) {
            const rows = db
                .prepare("SELECT type, COUNT(*) AS n FROM session_message WHERE session_id = ? GROUP BY type")
                .all(sessionID) as { type: string; n: number }[];
            let user = 0;
            let ai = 0;
            for (const r of rows) {
                if (r.type === "user") {
                    user = r.n;
                } else if (r.type === "assistant") {
                    ai = r.n;
                }
            }
            return { user, ai };
        }
        const rows = db.prepare("SELECT data FROM message WHERE session_id = ?").all(sessionID) as { data: string }[];
        let user = 0;
        let ai = 0;
        for (const r of rows) {
            try {
                const d = JSON.parse(r.data) as { role?: unknown };
                if (d.role === "user") {
                    user++;
                } else if (d.role === "assistant") {
                    ai++;
                }
            } catch {
                // 스킵
            }
        }
        return { user, ai };
    } catch {
        return { user: 0, ai: 0 };
    } finally {
        db.close();
    }
}

// 탭의 현재 epoch 번호. compaction 횟수 = 지금 세대.
export function epochOf(sessionID: string): number {
    const path = dbPath();
    if (!path) {
        return 0;
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const row = db
            .prepare("SELECT COUNT(*) AS n FROM session_message WHERE session_id = ? AND type = 'compaction'")
            .get(sessionID) as { n: number };
        return row.n;
    } catch {
        return 0;
    } finally {
        db.close();
    }
}
// 메시지+파트 합산. 파트는 새 메시지에 딸린 것만 셈한다.
export function countNewer(sessionID: string, createdAt: number | null, messageId: string | null): number {
    const path = dbPath();
    if (!path) {
        return 0;
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const at = createdAt ?? 0;
        const mid = messageId ?? "";
        const msgs = db
            .prepare(
                "SELECT COUNT(*) AS n FROM session_message WHERE session_id = ? AND (time_created > ? OR (time_created = ? AND id > ?))",
            )
            .get(sessionID, at, at, mid) as { n: number };
        const parts = db
            .prepare(
                "SELECT COUNT(*) AS n FROM part p INNER JOIN session_message m ON m.id = p.message_id WHERE m.session_id = ? AND (m.time_created > ? OR (m.time_created = ? AND m.id > ?))",
            )
            .get(sessionID, at, at, mid) as { n: number };
        return msgs.n + parts.n;
    } catch {
        return 0;
    } finally {
        db.close();
    }
}

// 탭 최신점. push 워터마크 기록용.
export function latestOf(sessionID: string): { at: number; id: string; seq: number } | null {
    const path = dbPath();
    if (!path) {
        return null;
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const row = db
            .prepare("SELECT time_created AS at, id, seq FROM session_message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1")
            .get(sessionID) as { at: number | null; id: string; seq: number | null } | undefined;
        if (!row) {
            return null;
        }
        return { at: row.at ?? 0, id: row.id, seq: row.seq ?? 0 };
    } catch {
        return null;
    } finally {
        db.close();
    }
}

// 워터마크 없으면 탭 전체 행 수 (메시지+파트). 첫 push 표시용.
export function countAll(sessionID: string): number {
    const path = dbPath();
    if (!path) {
        return 0;
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const msgs = db.prepare("SELECT COUNT(*) AS n FROM session_message WHERE session_id = ?").get(sessionID) as {
            n: number;
        };
        const parts = db
            .prepare("SELECT COUNT(*) AS n FROM part p INNER JOIN session_message m ON m.id = p.message_id WHERE m.session_id = ?")
            .get(sessionID) as { n: number };
        return msgs.n + parts.n;
    } catch {
        return 0;
    } finally {
        db.close();
    }
}

export interface SessionUsage {
    input: number | null;
    output: number | null;
    reasoning: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    msgUser: number;
    msgAssistant: number;
}

export interface TabMessage {
    id: string;
    type: string;
    seq: number;
    createdAt: number | null;
    updatedAt: number | null;
    data: string;
}

export interface TabPart {
    id: string;
    messageId: string;
    createdAt: number | null;
    updatedAt: number | null;
    data: string;
}

export interface TabPackage {
    tabId: string;
    exportedAt: number;
    flavor?: "v1" | "v2" | null;
    title?: string | null;
    directory?: string | null;
    repo?: TabRepo | null;
    version?: string | null;
    agent?: string | null;
    modelJson?: string | null;
    messages: TabMessage[];
    parts: TabPart[];
}

// 로컬 DB 맛보기. session_message에 행이 있으면 v2, 없으면 v1 (message+part).
function dbFlavor(): "v1" | "v2" {
    const path = dbPath();
    if (!path) {
        return "v1";
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const row = db.prepare("SELECT COUNT(*) AS n FROM session_message").get() as { n: number };
        return row.n > 0 ? "v2" : "v1";
    } catch {
        return "v1";
    } finally {
        db.close();
    }
}

// 부모 세션 id. 없으면 null (루트). v2 우선, v1 폴백.
export function sessionParentId(sessionID: string): string | null {
    const path = dbPath();
    if (!path) {
        return null;
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const v2 = db.prepare("SELECT parent_id FROM session_v2 WHERE id = ?").get(sessionID) as
            | { parent_id: string | null }
            | undefined;
        if (v2) {
            return v2.parent_id ?? null;
        }
        const v1 = db.prepare("SELECT parent_id FROM session WHERE id = ?").get(sessionID) as
            | { parent_id: string | null }
            | undefined;
        return v1?.parent_id ?? null;
    } catch {
        return null;
    } finally {
        db.close();
    }
}

// 직계 자식 세션 id 목록.
export function childSessionIds(parentID: string): string[] {
    const path = dbPath();
    if (!path) {
        return [];
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const v2 = db.prepare("SELECT id FROM session_v2 WHERE parent_id = ?").all(parentID) as { id: string }[];
        if (v2.length > 0) {
            return v2.map((r) => r.id);
        }
        const v1 = db.prepare("SELECT id FROM session WHERE parent_id = ?").all(parentID) as { id: string }[];
        return v1.map((r) => r.id);
    } catch {
        return [];
    } finally {
        db.close();
    }
}

export function sessionExists(sessionID: string): boolean {
    const path = dbPath();
    if (!path) {
        return false;
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const row = db.prepare("SELECT id FROM session WHERE id = ?").get(sessionID) as { id: string } | undefined;
        return !!row;
    } catch {
        return false;
    } finally {
        db.close();
    }
}

// v1 읽기. message 테이블 role을 type으로, 순서를 seq로 쓴다. compaction 절단 없음.
function readTabPackageV1(db: SqliteDatabase, sessionID: string): { messages: TabMessage[]; parts: TabPart[] } {
    const msgs = db
        .prepare("SELECT id, time_created AS createdAt, time_updated AS updatedAt, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC")
        .all(sessionID) as { id: string; createdAt: number | null; updatedAt: number | null; data: string }[];
    const messages: TabMessage[] = msgs.map((m, i) => {
        let role = "assistant";
        try {
            const d = JSON.parse(m.data) as { role?: unknown };
            if (typeof d.role === "string" && d.role.length > 0) {
                role = d.role;
            }
        } catch {
            // 원문 유지
        }
        return { id: m.id, type: role, seq: i, createdAt: m.createdAt, updatedAt: m.updatedAt, data: m.data };
    });
    const parts = db
        .prepare("SELECT id, message_id AS messageId, time_created AS createdAt, time_updated AS updatedAt, data FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC")
        .all(sessionID) as unknown as TabPart[];
    return { messages, parts };
}

export interface TabRepo {
    directory: string | null;
    remote: string | null;
    branch: string | null;
}

export function repoForDirectory(directory: string | null): TabRepo {
    if (!directory) {
        return { directory: null, remote: null, branch: null };
    }
    return { directory, remote: gitRemote(directory), branch: gitBranch(directory) };
}

// remote 같은 로컬 폴더 찾기. 없으면 null.
export function findLocalDirByRemote(remote: string): string | null {
    if (!remote) {
        return null;
    }
    for (const dir of localProjectDirs()) {
        try {
            if (gitRemote(dir) === remote) {
                return dir;
            }
        } catch {
            // 다음 후보
        }
    }
    return null;
}

// 탭 작업폴더 재지정. 단일 컬럼이라 안전.
export function setTabDirectory(tabId: string, directory: string): void {
    setSessionProject(tabId, directory);
}

function gitRemote(dir: string): string | null {
    try {
        const out = execSync("git remote get-url origin", { cwd: dir, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        const remote = out.trim();
        return remote.length > 0 ? remote : null;
    } catch {
        return null;
    }
}

function gitBranch(dir: string): string | null {
    try {
        const out = execSync("git branch --show-current", { cwd: dir, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        const branch = out.trim();
        return branch.length > 0 ? branch : null;
    } catch {
        return null;
    }
}

function gitText(dir: string, args: string[]): string | null {
    try {
        const out = execFileSync("git", args, {
            cwd: dir,
            timeout: 5000,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        return out.length > 0 ? out : null;
    } catch {
        return null;
    }
}

// OpenCode가 리모트로 프로젝트 id를 만드는 방식 그대로.
// sha1("git-remote:" + host.toLowerCase() + "/" + 경로)
export function remoteProjectId(remote: string): string | null {
    const raw = remote.trim();
    if (!raw) {
        return null;
    }
    let host: string | null = null;
    let path: string | null = null;
    try {
        const url = new URL(raw);
        if (url.protocol === "file:") {
            return null;
        }
        host = url.hostname;
        path = url.pathname;
    } catch {
        // git@github.com:user/repo.git 형태
        const match = raw.match(/^([^@/:]+@)?([^/:]+):(.+)$/);
        if (!match) {
            return null;
        }
        host = match[2];
        path = match[3];
    }
    const normalized = path.replace(/^\/+/, "").replace(/\.git\/?$/, "").replace(/\/+$/, "");
    if (!host || !normalized) {
        return null;
    }
    return createHash("sha1").update(`git-remote:${host.toLowerCase()}/${normalized}`).digest("hex");
}

export interface ResolvedProject {
    id: string;
    worktree: string;
    vcs: string | null;
}

// OpenCode의 Project.resolve 순서: .git/opencode → 리모트 해시 → 첫 커밋 → global
export function resolveProject(directory: string): ResolvedProject {
    const top = gitText(directory, ["rev-parse", "--show-toplevel"]);
    const store = gitText(directory, ["rev-parse", "--git-common-dir"]);
    if (top && store) {
        try {
            const committed = readFileSync(join(resolve(directory, store), "opencode"), "utf8").trim();
            if (committed.length > 0) {
                return { id: committed, worktree: top, vcs: "git" };
            }
        } catch {
            // 파일이 없으면 다음 규칙
        }
    }
    if (top) {
        const remote = gitText(directory, ["remote", "get-url", "origin"]);
        const fromRemote = remote ? remoteProjectId(remote) : null;
        if (fromRemote) {
            return { id: fromRemote, worktree: top, vcs: "git" };
        }
        const root = gitText(directory, ["rev-list", "--max-parents=0", "--max-count=1", "HEAD"]);
        if (root) {
            return { id: root, worktree: top, vcs: "git" };
        }
    }
    return { id: "global", worktree: top ?? "/", vcs: top ? "git" : null };
}

// 고른 폴더의 project 행이 없으면 만든다.
// (기존에는 아무 프로젝트에나 붙여서 탭이 엉뚱한 프로젝트로 갔다.)
function ensureProjectRow(db: SqliteDatabase, directory: string): ResolvedProject {
    let columns: Set<string>;
    try {
        columns = new Set(
            (db.prepare("SELECT name FROM pragma_table_info('project')").all() as { name: string }[]).map((row) => row.name),
        );
    } catch {
        return resolveProject(directory);
    }
    const resolved = resolveProject(directory);
    const byId = db.prepare("SELECT id FROM project WHERE id = ?").get(resolved.id) as { id: string } | undefined;
    if (byId) {
        return resolved;
    }
    // id 규칙이 달라져도 같은 worktree면 기존 행을 재사용한다.
    const byWorktree = db.prepare("SELECT id FROM project WHERE worktree = ?").get(resolved.worktree) as
        | { id: string }
        | undefined;
    if (byWorktree) {
        return { ...resolved, id: byWorktree.id };
    }
    const now = Date.now();
    const values: Record<string, string | number | null> = {
        id: resolved.id,
        worktree: resolved.worktree,
        time_created: now,
        time_updated: now,
    };
    if (columns.has("vcs")) {
        values.vcs = resolved.vcs;
    }
    if (columns.has("sandboxes")) {
        values.sandboxes = "[]";
    }
    if (columns.has("name")) {
        values.name = null;
    }
    if (columns.has("commands")) {
        values.commands = null;
    }
    const names = Object.keys(values);
    db.prepare(
        `INSERT INTO project (${names.map((name) => `\`${name}\``).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    ).run(...names.map((name) => values[name]));
    return resolved;
}

// link에서 고른 폴더를 세션의 프로젝트로 확정한다.
// OpenCode는 project_id로 탭을 묶으므로 directory와 project_id를 함께 바꾼다.
export function setSessionProject(tabId: string, directory: string): ResolvedProject {
    const path = dbPath();
    if (!path) {
        throw new Error("opencode db not found");
    }
    const db = openSqlite(path);
    try {
        const project = ensureProjectRow(db, directory);
        for (const table of ["session", "session_v2"]) {
            let columns: Set<string>;
            try {
                columns = new Set(
                    (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map(
                        (row) => row.name,
                    ),
                );
            } catch {
                continue;
            }
            if (columns.size === 0) {
                continue;
            }
            const sets: string[] = [];
            const params: unknown[] = [];
            if (columns.has("directory")) {
                sets.push("directory = ?");
                params.push(directory);
            }
            if (columns.has("project_id")) {
                sets.push("project_id = ?");
                params.push(project.id);
            }
            if (sets.length === 0) {
                continue;
            }
            try {
                db.prepare(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`).run(...params, tabId);
            } catch {
                // v1에 해당 행이 없을 수 있다.
            }
        }
        return project;
    } finally {
        db.close();
    }
}

// 로컬 후보 폴더 목록. OpenCode가 아는 폴더만. 전수 탐색 없음.
export function localProjectDirs(): string[] {
    const path = dbPath();
    if (!path) {
        return [];
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const rows = db.prepare("SELECT worktree FROM project WHERE worktree IS NOT NULL AND worktree != ''").all() as {
            worktree: string;
        }[];
        return [...new Set(rows.map((r) => r.worktree))];
    } catch {
        return [];
    } finally {
        db.close();
    }
}
// OpenCode 의 내부 카운터(event_sequence)를 실제 최대 seq 에 맞춘다.
//
// 왜 필요한가: session_message 에 UNIQUE(session_id, seq) 가 있다.
// OpenCode 는 다음 메시지를 쓸 때 event_sequence.seq + 1 을 seq 로 쓴다.
// pull 로 행을 넣으면서 seq 를 재부여하면(=MAX(seq)+1 부터) event_sequence 가 뒤처진다.
// 그러면 OpenCode 가 이미 점유된 seq 를 다시 써서 UNIQUE 위반 → 500.
// 이 함수를 부르면 카운터가 항상 실제 max 이상이라 충돌이 없다.
function syncEventSequence(db: SqliteDatabase, sessionID: string): void {
    try {
        const cols = db.prepare("SELECT name FROM pragma_table_info('event_sequence')").all() as { name: string }[];
        const names = new Set(cols.map((c) => c.name));
        if (!names.has("aggregate_id") || !names.has("seq")) {
            return;
        }
        const maxRow = db
            .prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM session_message WHERE session_id = ?")
            .get(sessionID) as { maxSeq: number };
        const maxSeq = maxRow.maxSeq;
        if (names.has("owner_id")) {
            db.prepare(
                "INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES (?, ?, NULL) ON CONFLICT(aggregate_id) DO UPDATE SET seq = MAX(event_sequence.seq, excluded.seq)",
            ).run(sessionID, maxSeq);
        } else {
            db.prepare(
                "INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, ?) ON CONFLICT(aggregate_id) DO UPDATE SET seq = MAX(event_sequence.seq, excluded.seq)",
            ).run(sessionID, maxSeq);
        }
    } catch {
        // 카운터 테이블이 없으면 무시. OpenCode 가 알아서 만든다.
    }
}

// v2는 session_message, v1은 message+part에서 읽는다.
export function readTabPackage(
    sessionID: string,
    since?: { at: number; id: string; seq?: number } | null,
): TabPackage | null {
    const path = dbPath();
    if (!path) {
        throw new Error("opencode db not found");
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const meta = (db.prepare("SELECT title, directory, version, agent, model FROM session WHERE id = ?").get(sessionID) ??
            db.prepare("SELECT title, directory, version, agent, model FROM session_v2 WHERE id = ?").get(sessionID)) as
            | { title: string; directory: string; version: string; agent: string | null; model: string | null }
            | undefined;
        if (dbFlavor() === "v1") {
            const v1 = readTabPackageV1(db, sessionID);
            // v1은 증분 필터를 적용하지 않는다 (전체).
            return {
                tabId: sessionID,
                exportedAt: Date.now(),
                flavor: "v1" as const,
                title: meta?.title ?? null,
                directory: meta?.directory ?? null,
                repo: repoForDirectory(meta?.directory ?? null),
                version: meta?.version ?? null,
                agent: meta?.agent ?? null,
                modelJson: meta?.model ?? null,
                messages: v1.messages,
                parts: v1.parts,
            };
        }
        let cut = -1;
        const bounds = db
            .prepare("SELECT seq FROM session_message WHERE session_id = ? AND type = 'compaction' ORDER BY seq DESC LIMIT 1")
            .all(sessionID) as { seq: number }[];
        if (bounds.length > 0) {
            cut = bounds[0].seq;
        }
        // push mark는 id로 식별하고, 비교는 "이 PC의" seq로 한다.
        // DB에 저장된 push_mark_seq는 보낸 PC의 로컬 카운터다. pull은 받은 메시지의 seq를
        // 새로 부여하므로 그 숫자를 그대로 비교하면 새 메시지가 0건으로 보여 push가 조용히
        // 건너뛰어진다. 기준점 메시지의 로컬 seq를 조회하면 시계 차이도 동률 문제도 없다.
        // 기준점 메시지가 이 PC에 없으면(새 epoch) compaction 이후 전체를 보낸다.
        let markSeq: number | null = null;
        if (since) {
            const found = db
                .prepare("SELECT seq FROM session_message WHERE session_id = ? AND id = ? AND seq > ?")
                .get(sessionID, since.id, cut) as { seq: number } | undefined;
            markSeq = found?.seq ?? null;
        }
        const msgQuery =
            "SELECT id, type, seq, time_created AS createdAt, time_updated AS updatedAt, data FROM session_message WHERE session_id = ? AND seq > ? ORDER BY id ASC";
        const msgParams: unknown[] = [sessionID, markSeq === null ? cut : markSeq];
        const messages = db.prepare(msgQuery).all(...msgParams) as unknown as (TabMessage & { type: string })[];
        if (messages.length === 0) {
            return null;
        }
        const v2dir = (() => {
            try {
                const r = db.prepare("SELECT directory FROM session_v2 WHERE id = ?").get(sessionID) as
                    | { directory: string | null }
                    | undefined;
                return r?.directory ?? null;
            } catch {
                return null;
            }
        })();
        const msgIds = messages.map((m) => m.id);
        const parts =
            msgIds.length === 0
                ? []
                : (db
                      .prepare(
                          `SELECT p.id, p.message_id AS messageId, p.time_created AS createdAt, p.time_updated AS updatedAt, p.data FROM part p WHERE p.message_id IN (${msgIds.map(() => "?").join(",")})`,
                      )
                      .all(...msgIds) as unknown as TabPart[]);
        return {
            tabId: sessionID,
            exportedAt: Date.now(),
            flavor: "v2" as const,
            title: meta?.title ?? null,
            directory: meta?.directory ?? null,
            repo: repoForDirectory(v2dir ?? meta?.directory ?? null),
            version: meta?.version ?? null,
            agent: meta?.agent ?? null,
            modelJson: meta?.model ?? null,
            messages: messages.map((m) => ({ id: m.id, type: m.type, seq: m.seq, createdAt: m.createdAt, updatedAt: m.updatedAt, data: m.data })),
            parts,
        };
    } finally {
        db.close();
    }
}

function ensureSessionV2Parent(
    db: SqliteDatabase,
    pkg: TabPackage,
    dir: string,
    now: number,
    fallbackTitle?: string | null,
): boolean {
    let columns: Set<string>;
    try {
        const rows = db.prepare("SELECT name FROM pragma_table_info('session_v2')").all() as { name: string }[];
        if (rows.length === 0) {
            return false;
        }
        columns = new Set(rows.map((row) => row.name));
    } catch {
        return false;
    }

    const existing = db.prepare("SELECT project_id FROM session_v2 WHERE id = ?").get(pkg.tabId) as
        | { project_id: string | null }
        | undefined;
    if (existing) {
        return false;
    }

    const v1 = db.prepare("SELECT project_id FROM session WHERE id = ?").get(pkg.tabId) as
        | { project_id: string | null }
        | undefined;
    // v1의 project_id가 잘못되어 있을 수 있으므로 폴더 기준으로 다시 계산한다.
    let projectId: string | null = null;
    try {
        const resolved = ensureProjectRow(db, dir);
        const found = db.prepare("SELECT id FROM project WHERE id = ?").get(resolved.id) as { id: string } | undefined;
        projectId = found?.id ?? null;
    } catch {
        projectId = null;
    }
    if (!projectId) {
        projectId = v1?.project_id ?? null;
    }
    if (!projectId) {
        throw new Error("no project row to attach the tab to");
    }

    let sibling1: { version?: string; agent?: string | null; model?: string | null } | undefined;
    let sibling2: { version?: string; agent?: string | null; model?: string | null } | undefined;
    try {
        sibling1 = db.prepare("SELECT version, agent, model FROM session LIMIT 1").get() as typeof sibling1;
    } catch {
        sibling1 = undefined;
    }
    try {
        sibling2 = db.prepare("SELECT version, agent, model FROM session_v2 LIMIT 1").get() as typeof sibling2;
    } catch {
        sibling2 = undefined;
    }

    const values: Record<string, string | number | null> = {
        id: pkg.tabId,
        project_id: projectId,
        slug: pkg.tabId,
        directory: dir,
        version: pkg.version ?? sibling1?.version ?? sibling2?.version ?? "unknown",
        time_created: now,
        time_updated: now,
    };
    if (columns.has("title")) values.title = pkg.title ?? fallbackTitle ?? pkg.tabId;
    if (columns.has("agent")) values.agent = pkg.agent ?? sibling1?.agent ?? sibling2?.agent ?? null;
    if (columns.has("model")) values.model = pkg.modelJson ?? sibling1?.model ?? sibling2?.model ?? null;

    const keys = Object.keys(values);
    db.prepare(`INSERT INTO session_v2 (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(
        ...keys.map((key) => values[key]),
    );
    return true;
}

// 인계 적용 upsert. 탭 없으면 생성, 있으면 병합. id는 유지, 그릇은 로컬 맛보기.
// v1(message+part) ⇄ v2(session_message) 교차는 메시지+파트 행 단위 변환이다.
export function applyTabPackageUpsert(pkg: TabPackage, fallbackTitle?: string | null): { created: boolean; messages: number; parts: number } {
    const path = dbPath();
    if (!path) {
        throw new Error("opencode db not found");
    }
    const db = openSqlite(path);
    try {
        const exists = db.prepare("SELECT id FROM session WHERE id = ?").get(pkg.tabId) as { id: string } | undefined;
        let created = false;
        const now = Date.now();
        const dir = pkg.directory ?? process.cwd();
        if (!exists) {
            const proj = ensureProjectRow(db, dir);
            const sibling = db.prepare("SELECT version, agent, model FROM session LIMIT 1").get() as
                | { version: string; agent: string | null; model: string | null }
                | undefined;
            db.prepare(
                "INSERT INTO session (id, project_id, slug, directory, title, version, agent, model, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ).run(
                pkg.tabId,
                proj.id,
                pkg.tabId,
                dir,
                pkg.title ?? fallbackTitle ?? pkg.tabId,
                pkg.version ?? sibling?.version ?? "unknown",
                pkg.agent ?? sibling?.agent ?? null,
                pkg.modelJson ?? sibling?.model ?? null,
                now,
                now,
            );
            created = true;
        } else {
            db.prepare("UPDATE session SET title = ?, time_updated = ? WHERE id = ?").run(
                pkg.title ?? fallbackTitle ?? pkg.tabId,
                now,
                pkg.tabId,
            );
        }
        // v2 부모가 없으면 이후 session_message 삽입이 FK 위반한다.
        // v1만 존재하고 v2가 누락된 채 pull된 실패 케이스도 이 보완으로 해소된다.
        const v2Created = ensureSessionV2Parent(db, pkg, dir, now, fallbackTitle);
        created = created || v2Created;
        const flavor: "v1" | "v2" = (() => {
            try {
                const r = db.prepare("SELECT COUNT(*) AS n FROM session_message").get() as { n: number };
                return r.n > 0 ? "v2" : "v1";
            } catch {
                return "v1";
            }
        })();
        let messages = 0;
        let parts = 0;
        // 그릇이 다르면 통째로 번역한다. id는 유지.
        let writeMessages = pkg.messages;
        let writeParts = pkg.parts;
        const srcFlavor = pkgFlavor(pkg);
        if (srcFlavor !== flavor) {
            const dirRow = db.prepare("SELECT directory FROM session WHERE id = ?").get(pkg.tabId) as
                | { directory: string }
                | undefined;
            const sib = db.prepare("SELECT agent, model FROM session LIMIT 1").get() as
                | { agent: string | null; model: string | null }
                | undefined;
            const modelObj = parseModel(pkg.modelJson ?? sib?.model ?? null);
            const cctx = {
                directory: pkg.directory ?? dirRow?.directory ?? dir,
                agent: pkg.agent ?? sib?.agent ?? "build",
                modelID: modelObj.id ?? "unknown",
                providerID: modelObj.providerID ?? "opencode",
                now,
            };
            const converted = srcFlavor === "v2" ? toV1(pkg, cctx) : toV2(pkg, cctx);
            writeMessages = converted.messages;
            writeParts = converted.parts;
            if (converted.skipped > 0) {
                console.log(`  skipped ${converted.skipped} rows (unknown shape)`);
            }
            if (flavor === "v1") {
                // 쓰기 전 게이트. 빠진 키가 있으면 기록하고 중단한다.
                let prevOk = false;
                for (const m of writeMessages) {
                    const problems = v1MessageProblems(m.data, prevOk);
                    if (problems.length > 0) {
                        throw new Error(`v1 gate: message ${m.id} missing ${problems.join(", ")}`);
                    }
                    prevOk = true;
                }
                for (const p of writeParts) {
                    const problems = v1PartProblems(p.data);
                    if (problems.length > 0) {
                        throw new Error(`v1 gate: part ${p.id} missing ${problems.join(", ")}`);
                    }
                }
            }
        }
        db.exec("BEGIN");
        try {
            if (flavor === "v2") {
                const maxRow = db.prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM session_message WHERE session_id = ?").get(pkg.tabId) as {
                    maxSeq: number;
                };
                let seq = maxRow.maxSeq;
                const putMsg = db.prepare(
                    "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET type = excluded.type, data = excluded.data, time_updated = excluded.time_updated WHERE coalesce(excluded.time_updated, excluded.time_created) > coalesce(session_message.time_updated, session_message.time_created)",
                );
                for (const m of writeMessages) {
                    seq += 1;
                    putMsg.run(m.id, pkg.tabId, m.type, seq, m.createdAt ?? now, m.updatedAt ?? now, m.data);
                    messages++;
                }
            } else {
                const putMsg = db.prepare(
                    "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, time_updated = excluded.time_updated",
                );
                let prevId: string | null = null;
                for (const m of writeMessages) {
                    const data = chainParent(m, prevId);
                    prevId = m.id;
                    if (!data) {
                        continue;
                    }
                    putMsg.run(m.id, pkg.tabId, m.createdAt ?? now, m.updatedAt ?? now, data);
                    messages++;
                }
            }
            const putPart = db.prepare(
                "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
            );
            for (const p of writeParts) {
                putPart.run(p.id, p.messageId, pkg.tabId, p.createdAt ?? now, p.updatedAt ?? now, p.data);
                parts++;
            }
            db.exec("COMMIT");
        } catch (err) {
            try {
                db.exec("ROLLBACK");
            } catch {
                // 무시
            }
            throw err;
        }
        // pull 로 seq 를 재부여했으므로 OpenCode 의 카운터를 맞춰준다 (없으면 다음 쓰기가 500).
        if (flavor === "v2") {
            syncEventSequence(db, pkg.tabId);
        }
        return { created, messages, parts };
    } finally {
        db.close();
    }
}

// v1 체인 규칙: assistant 행에 직전 id를 parentID로. user는 무부모.
function chainParent(m: TabMessage, prevId: string | null): string | null {
    let d: Record<string, unknown>;
    try {
        d = JSON.parse(m.data) as Record<string, unknown>;
    } catch {
        return null;
    }
    if (d["role"] !== "assistant") {
        return m.data;
    }
    if (!prevId) {
        return m.data;
    }
    d["parentID"] = prevId;
    return JSON.stringify(d);
}

// pkg.modelJson 파싱. v2 객체 {id, providerID} 또는 v1 문자열.
function parseModel(modelJson?: string | null): { id: string | null; providerID: string | null } {
    if (!modelJson) {
        return { id: null, providerID: null };
    }
    try {
        const d = JSON.parse(modelJson) as { id?: unknown; providerID?: unknown };
        return {
            id: typeof d.id === "string" ? d.id : modelJson,
            providerID: typeof d.providerID === "string" ? d.providerID : null,
        };
    } catch {
        return { id: modelJson, providerID: null };
    }
}

// 마지막 assistant 호출 토큰 + 누적 메시지 횟수. 없으면 null/0.
export function sessionUsage(sessionID: string): SessionUsage {
    const empty: SessionUsage = {
        input: null,
        output: null,
        reasoning: null,
        cacheRead: null,
        cacheWrite: null,
        msgUser: 0,
        msgAssistant: 0,
    };
    const path = dbPath();
    if (!path) {
        return empty;
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const counts = db
            .prepare("SELECT type, COUNT(*) AS n FROM session_message WHERE session_id = ? GROUP BY type")
            .all(sessionID) as { type: string; n: number }[];
        for (const c of counts) {
            if (c.type === "user") {
                empty.msgUser = c.n;
            } else if (c.type === "assistant") {
                empty.msgAssistant = c.n;
            }
        }
        const last = db
            .prepare(
                "SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' AND json_extract(data, '$.tokens') IS NOT NULL ORDER BY seq DESC LIMIT 1",
            )
            .all(sessionID) as { data: string }[];
        if (last.length > 0) {
            try {
                const t = (JSON.parse(last[0].data) as { tokens?: Record<string, unknown> }).tokens ?? {};
                const cache = (t.cache ?? {}) as Record<string, unknown>;
                const num = (v: unknown) => (typeof v === "number" ? v : null);
                empty.input = num(t.input);
                empty.output = num(t.output);
                empty.reasoning = num(t.reasoning);
                empty.cacheRead = num(cache.read);
                empty.cacheWrite = num(cache.write);
            } catch {
                // 부분 실패 무시
            }
        }
        return empty;
    } finally {
        db.close();
    }
}
export function readEpochRows(sessionID: string): ServerMessage[] {
    const path = dbPath();
    if (!path) {
        throw new Error("opencode db not found");
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const rows = db
            .prepare("SELECT id, type, time_created AS createdAt, data FROM session_message WHERE session_id = ? ORDER BY seq ASC")
            .all(sessionID) as { id: string; type: string; createdAt: number | null; data: string }[];
        let cut = 0;
        rows.forEach((r, i) => {
            if (r.type === "compaction") {
                cut = i;
            }
        });
        const out: ServerMessage[] = [];
        for (const r of rows.slice(cut)) {
            const m = toMessage(r);
            if (m) {
                out.push(m);
            }
        }
        return out;
    } finally {
        db.close();
    }
}

// ── raw 동기화 ────────────────────────────────────────────────
// 클라우드(session_message)와 로컬 SQLite 사이의 원본 행 이동.
// seq는 로컬 값이라 내보내지 않고, 받을 때 새로 부여한다.

export interface RawMessageRow {
    id: string;
    type: string;
    createdAt: number;
    updatedAt: number | null;
    data: string;
}

export interface RawPartRow {
    id: string;
    messageId: string;
    createdAt: number;
    updatedAt: number | null;
    data: string;
}

export function readRawMessages(
    sessionId: string,
    since?: { timeCreated: number; id: string; timeUpdated?: number } | null,
): RawMessageRow[] {
    const path = dbPath();
    if (!path) {
        return [];
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        let query =
            "SELECT id, type, time_created AS createdAt, time_updated AS updatedAt, data FROM session_message WHERE session_id = ?";
        const params: unknown[] = [sessionId];
        if (since) {
            // 스트리밍 중 data가 바뀐 행(time_updated)도 다시 보낸다.
            query +=
                " AND (time_created > ? OR (time_created = ? AND id > ?) OR coalesce(time_updated, time_created) > ?)";
            params.push(since.timeCreated, since.timeCreated, since.id, since.timeUpdated ?? 0);
        }
        query += " ORDER BY time_created ASC, id ASC";
        const rows = db.prepare(query).all(...params) as { id: string; type: string; createdAt: number; updatedAt: number | null; data: string }[];
        return rows.map((r) => ({ ...r, createdAt: r.createdAt ?? 0 }));
    } catch {
        return [];
    } finally {
        db.close();
    }
}

export function readRawParts(sessionId: string, messageIds: string[]): RawPartRow[] {
    if (messageIds.length === 0) {
        return [];
    }
    const path = dbPath();
    if (!path) {
        return [];
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const marks = messageIds.map(() => "?").join(",");
        const rows = db
            .prepare(
                `SELECT id, message_id AS messageId, time_created AS createdAt, time_updated AS updatedAt, data FROM part WHERE session_id = ? AND message_id IN (${marks})`,
            )
            .all(sessionId, ...messageIds) as { id: string; messageId: string; createdAt: number; updatedAt: number | null; data: string }[];
        return rows.map((r) => ({ ...r, createdAt: r.createdAt ?? 0 }));
    } catch {
        return [];
    } finally {
        db.close();
    }
}

export interface SessionStateRow {
    title: string | null;
    directory: string | null;
    agent: string | null;
    model: string | null;
    revert: string | null;
    parentId: string | null;
    updatedAt: number;
}

export function readSessionState(sessionId: string): SessionStateRow | null {
    const path = dbPath();
    if (!path) {
        return null;
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const v2 = db
            .prepare("SELECT title, directory, parent_id AS parentId, agent, model, revert, time_updated AS updatedAt FROM session_v2 WHERE id = ?")
            .get(sessionId) as { title: string | null; directory: string | null; parentId: string | null; agent: string | null; model: string | null; revert: string | null; updatedAt: number } | undefined;
        const v1 = db
            .prepare("SELECT title, directory, agent, model, revert, time_updated AS updatedAt FROM session WHERE id = ?")
            .get(sessionId) as { title: string | null; directory: string | null; agent: string | null; model: string | null; revert: string | null; updatedAt: number } | undefined;
        const row = v2 ?? v1;
        if (!row) {
            return null;
        }
        return {
            title: row.title ?? null,
            directory: row.directory ?? null,
            agent: row.agent ?? null,
            model: row.model ?? null,
            revert: (row as { revert?: string | null }).revert ?? null,
            parentId: (row as { parentId?: string | null }).parentId ?? null,
            updatedAt: row.updatedAt ?? 0,
        };
    } catch {
        return null;
    } finally {
        db.close();
    }
}

// 받은 상태(제목/모델/revert)를 로컬 세션에 반영한다. 존재하는 표만 건드린다.
export function applySessionState(
    sessionId: string,
    state: { title?: string | null; agent?: string | null; model?: string | null; revert?: string | null },
): void {
    const path = dbPath();
    if (!path) {
        return;
    }
    const db = openSqlite(path);
    try {
        const now = Date.now();
        const columns = (table: string): Set<string> => {
            try {
                return new Set((db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((r) => r.name));
            } catch {
                return new Set();
            }
        };
        for (const table of ["session", "session_v2"]) {
            const cols = columns(table);
            if (cols.size === 0) {
                continue;
            }
            const sets: string[] = [];
            const params: unknown[] = [];
            if (cols.has("title") && state.title != null) {
                sets.push("title = ?");
                params.push(state.title);
            }
            if (cols.has("agent") && state.agent != null) {
                sets.push("agent = ?");
                params.push(state.agent);
            }
            if (cols.has("model") && state.model != null) {
                sets.push("model = ?");
                params.push(state.model);
            }
            if (cols.has("revert")) {
                sets.push("revert = ?");
                params.push(state.revert ?? null);
            }
            if (cols.has("time_updated")) {
                sets.push("time_updated = ?");
                params.push(now);
            }
            if (sets.length === 0) {
                continue;
            }
            db.prepare(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`).run(...params, sessionId);
        }
    } catch {
        // 다음 동기화가 다시 시도한다.
    } finally {
        db.close();
    }
}

// recover의 `Replace local copy`용. 세션 행은 남기고 메시지·파트만 지운다.
export function clearLocalSessionData(sessionId: string): void {
    const path = dbPath();
    if (!path) {
        return;
    }
    const db = openSqlite(path);
    try {
        for (const [table, column] of [
            ["session_message", "session_id"],
            ["session_part", "session_id"],
            ["message", "session_id"],
            ["part", "session_id"],
        ]) {
            try {
                db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(sessionId);
            } catch {
                // 존재하지 않는 테이블/flavor는 무시
            }
        }
    } finally {
        db.close();
    }
}

// 최근 N행. 시작 시 복구 스윕에 쓴다 (중단된 답변이 워터마크 뒤로 밀린 경우).
export function readRecentMessages(sessionId: string, limit: number): RawMessageRow[] {
    const path = dbPath();
    if (!path) {
        return [];
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const rows = db
            .prepare(
                "SELECT id, type, time_created AS createdAt, time_updated AS updatedAt, data FROM session_message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT ?",
            )
            .all(sessionId, limit) as { id: string; type: string; createdAt: number; updatedAt: number | null; data: string }[];
        return rows.reverse().map((r) => ({ ...r, createdAt: r.createdAt ?? 0 }));
    } catch {
        return [];
    } finally {
        db.close();
    }
}

// v2 파트. AI 답변 본문과 도구 호출이 여기에 들어간다.
export interface RawSessionPartRow {
    messageId: string;
    ordinal: number;
    type: string;
    callId: string | null;
    createdAt: number;
    updatedAt: number | null;
    data: string;
}

export function readRawSessionParts(sessionId: string, messageIds: string[]): RawSessionPartRow[] {
    if (messageIds.length === 0) {
        return [];
    }
    const path = dbPath();
    if (!path) {
        return [];
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const marks = messageIds.map(() => "?").join(",");
        const rows = db
            .prepare(
                `SELECT message_id AS messageId, ordinal, type, call_id AS callId, time_created AS createdAt, time_updated AS updatedAt, data FROM session_part WHERE session_id = ? AND message_id IN (${marks}) ORDER BY message_id, ordinal`,
            )
            .all(sessionId, ...messageIds) as {
            messageId: string;
            ordinal: number;
            type: string;
            callId: string | null;
            createdAt: number;
            updatedAt: number | null;
            data: string;
        }[];
        return rows.map((r) => ({ ...r, createdAt: r.createdAt ?? 0 }));
    } catch {
        return [];
    } finally {
        db.close();
    }
}

// 받은 파트를 로컬 session_part에 적용한다. 메시지 적용 뒤에 호출해야 FK가 맞는다.
export function applySessionParts(sessionId: string, parts: RawSessionPartRow[]): number {
    if (parts.length === 0) {
        return 0;
    }
    const path = dbPath();
    if (!path) {
        return 0;
    }
    const db = openSqlite(path);
    try {
        const stmt = db.prepare(
            "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_id, ordinal) DO UPDATE SET type = excluded.type, call_id = excluded.call_id, time_updated = excluded.time_updated, data = excluded.data WHERE coalesce(excluded.time_updated, excluded.time_created) > coalesce(session_part.time_updated, session_part.time_created)",
        );
        let applied = 0;
        db.exec("BEGIN");
        try {
            for (const part of parts) {
                stmt.run(
                    part.messageId,
                    sessionId,
                    part.ordinal,
                    part.type,
                    part.callId,
                    part.createdAt,
                    part.updatedAt,
                    part.data,
                );
                applied += 1;
            }
            db.exec("COMMIT");
        } catch (error) {
            try {
                db.exec("ROLLBACK");
            } catch {
                // 무시
            }
            throw error;
        }
        return applied;
    } finally {
        db.close();
    }
}

// 이 세션에서 가장 최근에 갱신된 행의 시각. 업로드 필요 여부를 네트워크 없이 판단한다.
export function maxLocalUpdated(sessionId: string): number {
    const path = dbPath();
    if (!path) {
        return 0;
    }
    const db = openSqlite(path, { readOnly: true });
    try {
        const row = db
            .prepare(
                "SELECT max(coalesce(time_updated, time_created)) AS at FROM session_message WHERE session_id = ?",
            )
            .get(sessionId) as { at: number | null } | undefined;
        return row?.at ?? 0;
    } catch {
        return 0;
    } finally {
        db.close();
    }
}
