#!/usr/bin/env node
import { apiGet, discoverServer, type DiscoveredServer } from "./server";
import { cloudGet } from "./cloud";
import { hostInfo, readState, writeState, baseUrl, clearState } from "./device";
import { clearE2eeStore, removeSessionKey } from "./e2eeStore";
import { createRecoveryRecord, validateRecoveryPassword, type RecoveryRecord } from "./e2ee";
import {
    approveLinkRequest,
    cancelLinkRequest,
    createLinkRequest,
    getMyDeviceKeyStatus,
    getPrivateShareTitle,
    getRecoveryRecord,
    getRosterDocument,
    linkRequestSas,
    listE2eeDevices,
    listOnlineOtherE2eeDevices,
    listPendingLinkRequests,
    privateShareRef,
    privateSharesOf,
    receiveApprovedLinkKeys,
    receiveMissingPrivateKeys,
    recoverPrivateAccess,
    removeE2eeDevice,
    rotateAllPrivateSessions,
    saveRecoveryRecord,
    sharePrivateSession,
    waitForLinkRequest,
} from "./e2eeOps";
import { ensureService, installPlugin, installService, stopService, uninstallService } from "./service";
import { forkAndRegister } from "./fork";
import { ensureServer, killOwned, type ManagedServer } from "./serve";
import { syncSessions } from "./sessions";
import { syncCatalog } from "./catalog";
import { startSubscription, type BusEvent } from "./subscribe";
import {
    downloadSession,
    invalidateSharedCache,
    linkSession,
    listShared,
    listShares,
    notifyLinkFinished,
    removeSharedSession,
    remoteVersion,
    shareSession,
    syncShared,
    uploadSession,
    type ShareInfo,
} from "./rawsync";
import { queueNotice } from "./notice";
import { autoRestartOpenCode, queueRestartPrompt, shutdownPrompts } from "./appPrompt";
import { pollLinkPrompts, shutdownLinkPrompts } from "./linkPrompt";
import { checkboxPick, radioPick } from "./pick";
import {
    clearLocalSessionData,
    countAll,
    countNewer,
    findLocalDirByRemote,
    latestOf,
    localRoleCounts,
    repoForDirectory,
    readSessionState,
    resolveProject,
    sessionExists,
    setSessionProject,
    setTabDirectory,
} from "./localdb";
import { askHidden, askTyped, isDir, pickDirectory } from "./sysdialog";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { pushPending } from "./permissions";
import { pollCommands } from "./commands";

interface SessionRow {
    id: string;
    title?: string;
    outcome?: string;
    time?: { updated?: number };
}

async function requireServer(): Promise<DiscoveredServer> {
    const server = await discoverServer();
    if (!server) {
        throw new Error("no running opencode server found. start `opencode serve` or open the desktop app first");
    }
    return server;
}

function ago(ms: number): string {
    const s = Math.floor(ms / 1000);
    if (s < 60) {
        return `${s}s ago`;
    }
    const m = Math.floor(s / 60);
    if (m < 60) {
        return `${m}m ago`;
    }
    const h = Math.floor(m / 60);
    if (h < 24) {
        return `${h}h ago`;
    }
    return `${Math.floor(h / 24)}d ago`;
}

async function onLogout(): Promise<void> {
    const { readState, clearState, baseUrl } = await import("./device.js");
    const state = readState();
    if (!state?.token) {
        throw new Error("not logged in. nothing to do");
    }
    // revoke 먼저. 실패하면 상태 유지 (살아있는 토큰 고아 방지).
    // 단 401은 서버에 세션이 없다는 뜻이라 로컬만 비운다.
    const res = await fetch(`${baseUrl()}/api/daemon/device/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${state.token}` },
        signal: AbortSignal.timeout(10000),
    });
    if (res.status === 401) {
        clearState();
        console.log("already logged out.");
        return;
    }
    if (!res.ok) {
        throw new Error(`revoke rejected: ${res.status}. state kept, try again online`);
    }
    clearState();
    console.log("logged out.");
    // 토큰이 없는 데몬이 계속 돌면 401만 반복한다. 유닛은 남기고 프로세스만 멈춘다.
    const stopped = stopService();
    if (stopped.ok) {
        console.log("background service stopped. run `localagents login` to start it again.");
    }
}

// 프로그램 제거. 서비스·복사본·상태를 모두 지운다 (logout과 다르다).
async function onUninstall(): Promise<void> {
    const state = readState();
    if (state?.token) {
        try {
            await fetch(`${baseUrl()}/api/daemon/device/revoke`, {
                method: "POST",
                headers: { Authorization: `Bearer ${state.token}` },
                signal: AbortSignal.timeout(10000),
            });
        } catch {
            // 오프라인이어도 제거는 진행한다.
        }
    }
    const service = uninstallService();
    clearState();
    clearE2eeStore();
    console.log(service.message);
    console.log("localagents is no longer running on this machine.");
}

async function onServiceInstall(): Promise<void> {
    const res = installService();
    console.log(res.message);
    if (!res.ok) {
        process.exitCode = 1;
    }
}

// 토큰 사전 검증. 죽은 토큰이면 작업 전에 로그인 메시지로 끝낸다.
async function ensureAuth(): Promise<{ deviceId: string; userId: string; token: string }> {
    const { readState, baseUrl } = await import("./device.js");
    const state = readState();
    if (!state?.token) {
        throw new Error("not logged in. run `localagents login` first");
    }
    let res: Response;
    try {
        res = await fetch(`${baseUrl()}/api/daemon/whoami`, {
            headers: { Authorization: `Bearer ${state.token}` },
            signal: AbortSignal.timeout(10000),
        });
    } catch {
        throw new Error("cloud unreachable. check your connection");
    }
    if (res.status === 401) {
        throw new Error("not logged in. run `localagents login` first");
    }
    if (!res.ok) {
        throw new Error(`cloud rejected auth check: ${res.status}`);
    }
    return { deviceId: state.deviceId, userId: state.userId, token: state.token };
}

// 1회성 share/link 진행률. n/전체만 보여준다.
function putCount(label: string, done: number, total: number | null): void {
    const width = 30;
    if (total && total > 0) {
        const pct = Math.min(100, Math.round((done / total) * 100));
        const filled = Math.round((pct / 100) * width);
        process.stdout.write(`\r  ${label} [${"#".repeat(filled)}${"-".repeat(width - filled)}] ${done}/${total}`);
        return;
    }
    process.stdout.write(`\r  ${label} ${done}`);
}

// 로컬 세션 하나를 고른다. 공유 시작(share)에서 쓴다.
async function pickLocalSession(
    server: DiscoveredServer,
    prompt: string,
    excludeIds?: Set<string>,
): Promise<string | null> {
    const body = (await apiGet(server, "/session")) as
        | { data?: { id: string; title?: string }[] }
        | { id: string; title?: string }[];
    const all = (Array.isArray(body) ? body : (body.data ?? [])).filter((item) => typeof item.id === "string");
    if (all.length === 0) {
        console.log("no sessions.");
        return null;
    }
    const list = excludeIds && excludeIds.size > 0 ? all.filter((item) => !excludeIds.has(item.id)) : all;
    if (list.length === 0) {
        console.log("Every local session is already shared. Remove one from the server first with `localagents sessions`.");
        return null;
    }
    console.log(prompt);
    const picked = await checkboxPick(
        list.map((item) => item.title ?? item.id.slice(0, 12)),
        [],
    );
    if (picked.length === 0) {
        console.log("Nothing picked.");
        return null;
    }
    return list[picked[0]].id;
}

async function setupRecoveryRecord(userId: string): Promise<RecoveryRecord | null> {
    console.log("Set a recovery password");
    console.log("You'll need this password if you lose all linked PCs. We can't reset it.\n");
    for (;;) {
        try {
            const first = await askHidden("Recovery password (hidden, at least 10 characters): ");
            try {
                validateRecoveryPassword(first);
            } catch (err) {
                console.log(`  ${err instanceof Error ? err.message : String(err)}. Try again.`);
                continue;
            }
            const second = await askHidden("Confirm recovery password (hidden): ");
            if (first !== second) {
                console.log("  Passwords do not match. Try again.");
                continue;
            }
            const { record } = await createRecoveryRecord(userId, first);
            await saveRecoveryRecord(record);
            return record;
        } catch (err) {
            if (err instanceof Error && err.message === "canceled") {
                console.log("\nCanceled.");
                return null;
            }
            throw err;
        }
    }
}

// 이 세션을 공유 세션으로 등록하고, 이 기기를 연동한다. 최초 전체 업로드까지 수행.
async function onShare(arg?: string): Promise<void> {
    const auth = await ensureAuth();
    const server = await ensureServer();
    const existingShares = await listShares();
    const sharedIds = new Set(existingShares.map((share) => share.sessionId));
    const explicitId = arg && arg.length > 0 ? arg : null;
    if (explicitId && sharedIds.has(explicitId)) {
        console.log(`${explicitId} is already shared. Remove it first with \`localagents sessions\` to share again.`);
        return;
    }
    const sessionId = explicitId ?? (await pickLocalSession(server, "Pick a session to share", sharedIds));
    if (!sessionId) {
        return;
    }
    let mode: "standard" | "private" = "standard";
    if (process.stdin.isTTY) {
        console.log("How should this session be shared?");
        const picked = await radioPick(
            [
                "Standard — Readable in the web inbox.",
                "Private — Only linked PCs can read it. The web inbox shows a lock.",
            ],
            0,
        );
        if (picked === null) {
            console.log("Nothing picked.");
            return;
        }
        mode = picked === 1 ? "private" : "standard";
    }

    if (mode === "private") {
        const roster = await getRosterDocument();
        if (
            roster &&
            !roster.document.devices.some((device) => device.device_id === auth.deviceId && device.status === "active")
        ) {
            console.log("This PC isn't linked to the Private sessions yet.\n");
            console.log("Turn on another PC that has shared or linked them, run");
            console.log("`localagents link` on this PC, then share again.");
            return;
        }
        let recovery = await getRecoveryRecord();
        if (!recovery) {
            recovery = await setupRecoveryRecord(auth.userId);
            if (!recovery) {
                console.log("Private sharing was canceled.");
                return;
            }
        }
        await sharePrivateSession(sessionId, recovery, (done, total) =>
            putCount(`sharing ${sessionId.slice(0, 12)}`, done, total),
        );
        process.stdout.write("\n");
        console.log("Encrypted and shared as Private.");
        console.log("The web inbox shows a locked session.");
        console.log("On another PC: localagents link\n");
        console.log("To open it on another PC, keep another PC that has shared or");
        console.log("linked the Private sessions online while approving it, or use");
        console.log("your recovery password.");
        const service = ensureService();
        console.log(service.message);
        return;
    }

    await shareSession(sessionId);
    const uploaded = await uploadSession(sessionId, true, (done, total) =>
        putCount(`sharing ${sessionId.slice(0, 12)}`, done, total),
    );
    process.stdout.write("\n");
    console.log(`shared ${sessionId.slice(0, 12)} — uploaded ${uploaded} messages.`);
    const service = ensureService();
    console.log(service.message);
    console.log("this device is linked. on another PC: localagents link");
}

// 공유 세션에 이 기기를 연동하고, 최초 전체 다운로드/적용까지 수행.
// 링크할 세션이 이 PC에서 무엇을 쓸지 고른다. 단일 선택 UI.
// 자동 판정은 하지 않는다. 이미 있는 폴더도 메뉴의 한 항목으로 보여준다.
type FolderChoice =
    | { kind: "folder"; directory: string }
    | { kind: "global" }
    | { kind: "defer" }
    | { kind: "skip" };

async function chooseFolder(title: string, startDir: string | null, prompt: string): Promise<FolderChoice> {
    // 다른 PC의 경로를 이 PC에 그대로 쓴다는 전제는 두지 않는다.
    // 이미 있는 폴더도 '현재 폴더 유지' 같은 항목 없이 항상 새로 고른다.
    const start = startDir && isDir(startDir) ? startDir : null;
    for (;;) {
        const labels = [
            "Choose a project folder…",
            "Clone the project first, then run link again",
            "Link without a project folder (global project)",
            "Skip this session",
        ];
        const actions = ["choose", "defer", "global", "skip"];

        console.log(`  What should ${title} use on this PC?`);
        console.log("  ↑/↓ move · enter select · esc cancel");
        const picked = await radioPick(labels, 0);
        if (picked === null) {
            return { kind: "skip" };
        }
        const action = actions[picked];
        if (action === "choose") {
            const pickedDir = await pickDirectory(start, prompt);
            if (!pickedDir || !isDir(pickedDir)) {
                console.log("  No folder selected. Choose again.");
                continue;
            }
            return { kind: "folder", directory: pickedDir };
        }
        if (action === "defer") {
            return { kind: "defer" };
        }
        if (action === "global") {
            return { kind: "global" };
        }
        return { kind: "skip" };
    }
}

function privateShareTimeLabel(share: ShareInfo): string {
    const sharedAt = Date.parse(share.sharedAt);
    if (!Number.isFinite(sharedAt)) {
        return "[Private] shared recently";
    }
    const elapsed = Date.now() - sharedAt;
    if (elapsed < 60_000) {
        return "[Private] shared just now";
    }
    return `[Private] shared ${ago(elapsed)}`;
}

async function ensureShareLabel(share: ShareInfo): Promise<string> {
    if (share.encryptionMode === "private") {
        const title = await getPrivateShareTitle(share);
        if (title) {
            share.title = title;
            return `[Private] ${title}`;
        }
        return privateShareTimeLabel(share);
    }
    return `[Standard] ${share.title ?? share.sessionId.slice(0, 12)}`;
}

// link는 기기당 한 번이다. 그래서 이 시점에 프로젝트 폴더를 항상 확정한다.
async function onLink(arg?: string, dirArg?: string): Promise<void> {
    await ensureAuth();
    const allShares = await listShares();
    if (allShares.length === 0) {
        console.log("no shared sessions. run `localagents share` on the other PC first.");
        return;
    }
    invalidateSharedCache();
    const linkedIds = new Set((await listShared()).map((item) => item.sessionId));
    const explicitId = arg && arg.length > 0 ? arg : null;
    let shares: ShareInfo[];
    let explicitLinked = false;
    if (explicitId) {
        const match = allShares.find((item) => item.sessionId === explicitId);
        if (!match) {
            console.log(`${explicitId} is not a shared session.`);
            return;
        }
        shares = [match];
        explicitLinked = linkedIds.has(explicitId);
    } else {
        shares = allShares.filter((item) => !linkedIds.has(item.sessionId));
        if (shares.length === 0) {
            console.log("Every shared session is already linked to this PC.");
            return;
        }
    }

    const labels = new Map<string, string>();
    for (const share of shares) {
        labels.set(share.sessionId, await ensureShareLabel(share));
    }
    const labelOf = (share: ShareInfo): string =>
        labels.get(share.sessionId) ??
        (share.encryptionMode === "private"
            ? privateShareTimeLabel(share)
            : `[Standard] ${share.title ?? share.sessionId.slice(0, 12)}`);

    let targets: string[] = [];
    if (explicitId) {
        targets = [explicitId];
        if (explicitLinked) {
            console.log(`${labelOf(shares[0])} is already linked to this PC. Re-linking to update its folder.`);
        }
    } else if (shares.length === 1) {
        // 하나뿐이면 체크박스로 번거롭게 하지 않는다.
        targets = [shares[0].sessionId];
        console.log(`1 shared session: ${labelOf(shares[0])}`);
    } else {
        console.log(`Shared sessions: ${shares.length}`);
        console.log("Choose the sessions to link to this PC.");
        console.log("  space = select · enter = confirm · ctrl+c = cancel");
        const picked = await checkboxPick(
            shares.map((item) =>
                item.encryptionMode === "private" ? labelOf(item) : `${labelOf(item)} · ${item.sessionId}`,
            ),
            [],
        );
        if (picked.length === 0) {
            console.log("Nothing picked.");
            return;
        }
        targets = picked.map((index) => shares[index].sessionId);
    }
    if (dirArg && targets.length !== 1) {
        console.log("--dir can only be used when linking a single session.");
        return;
    }

    const selectedPrivate = privateSharesOf(
        targets
            .map((sessionId) => shares.find((item) => item.sessionId === sessionId))
            .filter((item): item is ShareInfo => Boolean(item)),
    );
    let privateUnavailableReason: string | null = null;
    if (selectedPrivate.length > 0) {
        let status: string | null = null;
        try {
            status = await getMyDeviceKeyStatus();
        } catch (error) {
            console.log(`Private sessions are unavailable: ${error instanceof Error ? error.message : String(error)}`);
            privateUnavailableReason = "private sessions are unavailable";
        }
        if (!privateUnavailableReason && status !== "active") {
            let online: Awaited<ReturnType<typeof listOnlineOtherE2eeDevices>> = [];
            try {
                online = await listOnlineOtherE2eeDevices();
            } catch {
                online = [];
            }
            if (online.length === 0) {
                console.log("No PC that has shared or linked the Private sessions is online.\n");
                console.log("Turn on another PC that has shared or linked them, then run `localagents link` again.");
                console.log("If you no longer have another PC, use `localagents recover`.");
                privateUnavailableReason = "no linked PC was online to approve it";
            } else {
                console.log("Waiting for approval on another PC...");
                try {
                    const request = await createLinkRequest();
                    const sas = linkRequestSas(request);
                    console.log(`\nVerify this code matches on one of your linked PCs:\n    ${sas}\n\nCtrl+C to cancel\n`);
                    const onSigint = (): void => {
                        void cancelLinkRequest(request.requestId).finally(() => process.exit(130));
                    };
                    process.once("SIGINT", onSigint);
                    let resolved;
                    try {
                        resolved = await waitForLinkRequest(request);
                    } finally {
                        process.off("SIGINT", onSigint);
                    }
                    if (resolved.status === "approved") {
                        const count = await receiveApprovedLinkKeys(resolved, selectedPrivate);
                        console.log(`\nLinked ${count} Private session${count === 1 ? "" : "s"} to this PC.`);
                    } else if (resolved.status === "cancelled") {
                        console.log("\nApproval was cancelled.");
                        privateUnavailableReason = "approval was cancelled";
                    } else {
                        console.log("\nApproval timed out. run `localagents link` again.");
                        privateUnavailableReason = "approval timed out";
                    }
                } catch (error) {
                    console.log(`\nPrivate approval failed: ${error instanceof Error ? error.message : String(error)}`);
                    privateUnavailableReason = "private approval failed";
                }
            }
        } else if (!privateUnavailableReason && status === "active") {
            try {
                await receiveMissingPrivateKeys(selectedPrivate);
            } catch (error) {
                console.log(
                    `Private session keys are unavailable: ${error instanceof Error ? error.message : String(error)}`,
                );
                privateUnavailableReason = "private session keys were unavailable";
            }
        }

        if (privateUnavailableReason) {
            const blocked = new Set(selectedPrivate.map((share) => share.sessionId));
            targets = targets.filter((sessionId) => !blocked.has(sessionId));
            if (targets.length === 0) {
                console.log(`Private sessions weren't linked: ${privateUnavailableReason}.`);
                return;
            }
            console.log(
                `Private sessions weren't linked: ${privateUnavailableReason}. Continuing with Standard sessions.`,
            );
        } else {
            for (const share of selectedPrivate) {
                const title = await getPrivateShareTitle(share);
                if (title) {
                    share.title = title;
                    labels.set(share.sessionId, `[Private] ${title}`);
                }
            }
        }
    }

    console.log("");
    if (targets.length === 1) {
        console.log("This session is linked to one project folder on this PC.");
        console.log("Next, choose what it should use here (folder, clone first, global, or skip).");
    } else {
        console.log(`Linking ${targets.length} sessions. You choose what each one uses on this PC.`);
    }
    console.log("");

    const linked: { title: string; id: string; directory: string; applied: number }[] = [];
    const skipped: { title: string; id: string; reason: string }[] = [];
    const deferred: { title: string; id: string }[] = [];
    for (let index = 0; index < targets.length; index += 1) {
        const sessionId = targets[index];
        const share = shares.find((item) => item.sessionId === sessionId);
        if (!share) {
            continue;
        }
        const title = labelOf(share);
        const position = targets.length > 1 ? `[${index + 1}/${targets.length}] ` : "";
        console.log(`${position}${title}`);

        const currentDir = readSessionState(sessionId)?.directory ?? null;
        if (sessionExists(sessionId)) {
            console.log("  Existing local session found. Server history will be merged into it.");
            if (process.stdin.isTTY && !dirArg) {
                const answer = await askTyped("  Continue linking and merge with the local copy? [Y/n]: ");
                if (/^n(o)?$/i.test(answer.trim())) {
                    console.log("  skipped.");
                    skipped.push({ title, id: sessionId, reason: "local copy kept" });
                    continue;
                }
            }
        }

        let directory: string | null = null;
        if (dirArg) {
            if (!isDir(dirArg)) {
                console.log(`  skipped: not a folder (${dirArg}).`);
                skipped.push({ title, id: sessionId, reason: `not a folder: ${dirArg}` });
                continue;
            }
            directory = dirArg;
        } else if (process.stdin.isTTY) {
            const prompt =
                targets.length > 1
                    ? `Pick a folder for ${title} (${index + 1}/${targets.length})`
                    : `Pick a folder for ${title}`;
            const choice = await chooseFolder(title, currentDir, prompt);
            if (choice.kind === "skip") {
                console.log("  skipped.");
                skipped.push({ title, id: sessionId, reason: "skipped" });
                continue;
            }
            if (choice.kind === "defer") {
                console.log("  deferred: clone it on this PC, then link again.");
                deferred.push({ title, id: sessionId });
                continue;
            }
            directory = choice.kind === "global" ? "/" : choice.directory;
        } else if (currentDir && isDir(currentDir)) {
            directory = currentDir;
        } else {
            console.log("  skipped: no folder selected.");
            skipped.push({ title, id: sessionId, reason: "no folder selected" });
            continue;
        }
        console.log(`  folder: ${directory === "/" ? "(none — global project)" : directory}`);
        if (directory !== "/" && resolveProject(directory).id === "global") {
            console.log("  note: this folder is not a git repository. OpenCode groups it under the global project.");
        }

        try {
            const localLatest = sessionExists(sessionId) ? latestOf(sessionId) : null;
            const remote = localLatest ? await remoteVersion(sessionId).catch(() => null) : null;
            if (localLatest && remote?.id === localLatest.id) {
                console.log(`  Already up to date (latest ${localLatest.id.slice(0, 12)}). Skipping download.`);
                await linkSession(sessionId, {
                    downCursor: { timeCreated: localLatest.at, id: localLatest.id },
                });
                setSessionProject(sessionId, directory);
                linked.push({ title, id: sessionId, directory, applied: 0 });
            } else {
                const result = await downloadSession(
                    sessionId,
                    null,
                    1_000,
                    (done, total) => putCount(`${position}linking ${sessionId.slice(0, 12)}`, done, total),
                    directory,
                    share.encryptionMode === "private" ? privateShareRef(share) : undefined,
                );
                process.stdout.write("\n");
                // 다운로드·커서 갱신 뒤에 링크한다. 먼저 링크하면 같은 기기의 데몬이
                // link-changed를 받아 전체 세션을 CLI와 동시에 중복 다운로드한다.
                await linkSession(sessionId);
                // 이미 이 PC에 있던 세션이어도 고른 폴더로 프로젝트를 다시 맞춘다.
                setSessionProject(sessionId, directory);
                linked.push({ title, id: sessionId, directory, applied: result.applied });
            }
        } catch (error) {
            process.stdout.write("\n");
            const message = error instanceof Error ? error.message : String(error);
            console.log(`  failed: ${message}`);
            skipped.push({ title, id: sessionId, reason: message });
        }
        if (targets.length > 1) {
            console.log("");
        }
    }

    if (linked.length > 0) {
        console.log(`Linked ${linked.length} session${linked.length === 1 ? "" : "s"}:`);
        for (const item of linked) {
            const where = item.directory === "/" ? "(global project)" : item.directory;
            console.log(`  ${item.title} → ${where} (applied ${item.applied})`);
        }
    }
    if (skipped.length > 0) {
        console.log(`Skipped ${skipped.length} session${skipped.length === 1 ? "" : "s"}:`);
        for (const item of skipped) {
            console.log(`  ${item.title} (${item.reason})`);
        }
    }
    if (deferred.length > 0) {
        console.log(`Clone ${deferred.length === 1 ? "this project" : "these projects"} on this PC first, then link again:`);
        for (const item of deferred) {
            console.log(`  ${item.title}`);
            console.log(`    localagents link ${item.id}`);
        }
    }
    if (linked.length === 0) {
        console.log("nothing was linked.");
        return;
    }
    const service = ensureService();
    console.log(service.message);
    try {
        await notifyLinkFinished();
        console.log("OpenCode will restart automatically if it is running.");
    } catch {
        console.log("open the session in OpenCode. if it is not listed, reopen the app.");
    }
}

async function onApprove(): Promise<void> {
    await ensureAuth();
    const pending = await listPendingLinkRequests();
    if (pending.length === 0) {
        console.log("No pending PC link requests.");
        return;
    }
    for (const request of pending) {
        console.log("");
        console.log("A new PC wants to access your Private sessions.");
        console.log(`New PC: ${request.newDeviceId}`);
        console.log("\nVerify this code matches on the new PC:");
        console.log(`    ${linkRequestSas(request)}\n`);
        console.log("↑/↓ move · enter select · esc cancel");
        const picked = await radioPick(["Approve", "Reject", "Later"], 2);
        if (picked !== 0) {
            if (picked === 1) {
                try {
                    await cancelLinkRequest(request.requestId);
                    console.log("Rejected.");
                } catch (error) {
                    console.log(`Reject failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            } else {
                console.log("Left pending.");
            }
            continue;
        }
        try {
            const result = await approveLinkRequest(request);
            console.log(
                `Approved ${request.newDeviceId}. Shared ${result.envelopedSessions} Private session key${
                    result.envelopedSessions === 1 ? "" : "s"
                } (roster v${result.rosterVersion}).`,
            );
        } catch (error) {
            console.log(`Failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

async function onDevices(): Promise<void> {
    await ensureAuth();
    const state = readState();
    const devices = await listE2eeDevices();
    if (devices.length === 0) {
        console.log("No approved devices for Private sessions.");
        return;
    }
    const labelOf = (device: (typeof devices)[number]): string => {
        const self = device.deviceId === state?.deviceId ? " (this PC)" : "";
        const seen =
            typeof device.lastSeenAt === "number" ? ` · last seen ${ago(Date.now() - device.lastSeenAt)}` : "";
        return `${device.label ?? device.deviceId.slice(0, 8)}${self} · active${seen}`;
    };
    if (!process.stdin.isTTY) {
        for (const device of devices) {
            console.log(labelOf(device));
        }
        return;
    }
    console.log("Approved devices:");
    console.log("  ↑/↓ move · enter select · esc cancel");
    const picked = await radioPick(devices.map(labelOf), 0);
    if (picked === null) {
        return;
    }
    const target = devices[picked];
    const title = target.label ?? target.deviceId.slice(0, 8);
    console.log(`\n${title}`);
    if (target.deviceId === state?.deviceId) {
        console.log("This PC cannot be removed from itself. Run `localagents devices` on another linked PC.");
        return;
    }
    const menuPicked = await radioPick(["Remove device", "Back"], 1);
    if (menuPicked !== 0) {
        return;
    }
    const answer = await askTyped(
        `Remove "${title}" from your Private sessions?\nIt will no longer receive new session keys or data. [y/N]: `,
    );
    if (!/^y(es)?$/i.test(answer.trim())) {
        console.log("Canceled.");
        return;
    }
    try {
        const result = await removeE2eeDevice(target.deviceId);
        console.log(`Removed ${title} (roster v${result.rosterVersion}).`);
        console.log("Rotating Private session keys…");
        const rotated = await rotateAllPrivateSessions();
        console.log(`Rotated ${rotated} Private session${rotated === 1 ? "" : "s"}.`);
    } catch (error) {
        console.log(`Failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}

async function onRecover(): Promise<void> {
    await ensureAuth();
    const recovery = await getRecoveryRecord();
    if (!recovery) {
        console.log("No recovery key is configured for this account.");
        return;
    }
    console.log("Recover Private sessions\n");
    console.log("- Only Private sessions still shared on the server can be recovered.");
    console.log("- Local-only, removed, or server-deleted sessions cannot be recovered.");
    console.log("- Existing local data is never overwritten without asking.");
    console.log("- Standard sessions are not recovered with the recovery password.\n");

    let recovered = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        let password: string;
        try {
            password = await askHidden("Recovery password (hidden): ");
        } catch {
            console.log("\nCanceled.");
            return;
        }
        try {
            const result = await recoverPrivateAccess(password);
            console.log(
                `Recovered access to ${result.keyCount} Private session${result.keyCount === 1 ? "" : "s"} (roster v${result.rosterVersion}).`,
            );
            recovered = true;
            break;
        } catch (error) {
            console.log(`  Recovery failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    if (!recovered) {
        return;
    }

    const shares = privateSharesOf(await listShares());
    if (shares.length === 0) {
        console.log("No Private sessions are available to restore.");
        return;
    }
    for (const share of shares) {
        const title = await getPrivateShareTitle(share);
        if (title) {
            share.title = title;
        }
    }
    const labelOf = (share: (typeof shares)[number]): string =>
        `${share.title ?? share.sessionId.slice(0, 12)} · ${share.sessionId.slice(0, 12)}`;
    if (!process.stdin.isTTY) {
        for (const share of shares) {
            console.log(labelOf(share));
        }
        return;
    }
    console.log("Choose the sessions to restore.");
    console.log("  space = select · enter = confirm · ctrl+c = cancel");
    const picked = await checkboxPick(shares.map(labelOf), []);
    if (picked.length === 0) {
        console.log("Nothing picked.");
        return;
    }

    const restored: { title: string; id: string; directory: string; applied: number }[] = [];
    const skipped: { title: string; id: string; reason: string }[] = [];
    for (let index = 0; index < picked.length; index += 1) {
        const share = shares[picked[index]];
        const sessionId = share.sessionId;
        const title = share.title ?? sessionId.slice(0, 12);
        const position = picked.length > 1 ? `[${index + 1}/${picked.length}] ` : "";
        console.log(`${position}${title}`);

        const existing = sessionExists(sessionId);
        let replace = false;
        if (existing) {
            const conflict = await radioPick(
                ["Merge", "Replace local copy", "Skip this session"],
                2,
            );
            if (conflict === null || conflict === 2) {
                skipped.push({ title, id: sessionId, reason: "skipped" });
                continue;
            }
            replace = conflict === 1;
        }

        const currentDir = readSessionState(sessionId)?.directory ?? null;
        let directory: string | null = null;
        if (process.stdin.isTTY) {
            const choice = await chooseFolder(title, currentDir, `Pick a folder for ${title}`);
            if (choice.kind === "skip") {
                skipped.push({ title, id: sessionId, reason: "skipped" });
                continue;
            }
            if (choice.kind === "defer") {
                skipped.push({ title, id: sessionId, reason: "clone the project first, then run recover again" });
                continue;
            }
            directory = choice.kind === "global" ? "/" : choice.directory;
        } else if (currentDir && isDir(currentDir)) {
            directory = currentDir;
        } else {
            skipped.push({ title, id: sessionId, reason: "no folder selected" });
            continue;
        }
        if (replace) {
            clearLocalSessionData(sessionId);
        }
        try {
            const result = await downloadSession(
                sessionId,
                null,
                1_000,
                (done, total) => putCount(`${position}recovering ${sessionId.slice(0, 12)}`, done, total),
                directory,
                privateShareRef(share),
            );
            process.stdout.write("\n");
            await linkSession(sessionId);
            setSessionProject(sessionId, directory);
            restored.push({ title, id: sessionId, directory, applied: result.applied });
        } catch (error) {
            process.stdout.write("\n");
            const message = error instanceof Error ? error.message : String(error);
            skipped.push({ title, id: sessionId, reason: message });
        }
    }

    if (restored.length > 0) {
        console.log(`Restored ${restored.length} session${restored.length === 1 ? "" : "s"}:`);
        for (const item of restored) {
            const where = item.directory === "/" ? "(global project)" : item.directory;
            console.log(`  ${item.title} → ${where} (applied ${item.applied})`);
        }
    }
    if (skipped.length > 0) {
        console.log(`Skipped ${skipped.length} session${skipped.length === 1 ? "" : "s"}:`);
        for (const item of skipped) {
            console.log(`  ${item.title} (${item.reason})`);
        }
    }
    console.log("");
    console.log("This PC is now an approved device. Existing devices were not removed.");
    console.log("If a device was lost, remove it from another linked PC with `localagents devices`.");
}

// 작업폴더 확정. 자동 매칭 → 새로/기존 → 선택기/clone/검증.
async function resolveTabDir(remote: string | null, label: string): Promise<string | null> {
    if (remote) {
        const match = findLocalDirByRemote(remote);
        if (match) {
            console.log(`Matched folder: ${match}`);
            return match;
        }
    }
    console.log(`No local folder for ${label}${remote ? ` (${remote})` : ""}.`);
    const choice = (await askTyped("New clone or existing folder? [new/existing]: ")).toLowerCase();
    if (choice.startsWith("e")) {
        const dir = await pickDirectory();
        if (!dir || !isDir(dir)) {
            return null;
        }
        if (remote) {
            const got = repoForDirectory(dir).remote;
            if (got !== remote) {
                console.log(`Stopped: folder remote is ${got ?? "none"}, expected ${remote}.`);
                return null;
            }
        }
        return dir;
    }
    if (!remote) {
        return null;
    }
    const parent = await pickDirectory();
    if (!parent || !isDir(parent)) {
        return null;
    }
    const name = remote.split("/").pop()?.replace(/\.git$/, "") ?? "repo";
    const target = join(parent, name);
    console.log(`Cloning into ${target}...`);
    try {
        // remote 은 클라우드에서 오는 값이다. 셸로 넘기면 인젝션된다.
        // 인자를 배열로 넘겨 셸 해석을 없앤다.
        execFileSync("git", ["clone", remote, target], { timeout: 300000, stdio: "inherit" });
    } catch {
        console.log("Clone failed.");
        return null;
    }
    return target;
}

async function onWhoami(): Promise<void> {
    const state = readState();
    if (!state?.token) {
        throw new Error("not logged in. run `localagents login` first");
    }
    const res = await fetch(`${baseUrl()}/api/daemon/whoami`, {
        headers: { Authorization: `Bearer ${state.token}` },
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
        throw new Error(`whoami rejected: ${res.status}`);
    }
    const body = (await res.json()) as { data?: { email?: string | null; planId?: string } };
    console.log(`email: ${body.data?.email ?? "?"}`);
    console.log(`plan: ${body.data?.planId ?? "?"}`);
}

async function onStatus(): Promise<void> {
    const state = readState();
    if (!state) {
        throw new Error("not logged in. run `localagents login` first");
    }
    const host = hostInfo();
    console.log(`device: ${host.label}`);
    let server = "unreachable";
    try {
        const found = await discoverServer();
        if (found) {
            server = "ok";
        }
    } catch {
        // unreachable 유지
    }
    console.log(`server: ${server}`);
    console.log(`last sync: ${state.lastOkAt ? ago(Date.now() - state.lastOkAt) : "never"}`);
    if (!state.token) {
        console.log("pending: unknown (no token)");
        return;
    }
    // 401이면 로컬 상태에 죽은 토큰이 남아 있다는 뜻이다 (해제·회전). 안내를 위해 기억한다.
    let unauthorized = false;
    try {
        const res = await fetch(`${baseUrl()}/api/daemon/commands/pending`, {
            headers: { Authorization: `Bearer ${state.token}` },
            signal: AbortSignal.timeout(10000),
        });
        if (res.status === 401) {
            unauthorized = true;
            console.log("pending: unknown (not logged in)");
        } else if (res.status === 403) {
            console.log("pending: unknown (subscription required)");
        } else if (!res.ok) {
            console.log(`pending: unknown (http ${res.status})`);
        } else {
            const body = (await res.json()) as { data?: { pending?: number } };
            console.log(`pending: ${body.data?.pending ?? "?"} commands`);
        }
    } catch {
        console.log("pending: unknown (cloud unreachable)");
    }
    // 과금 상태. 403이면 트라이얼 종료 — 구독 안내를 붙인다.
    try {
        const res = await fetch(`${baseUrl()}/api/daemon/billing/status`, {
            headers: { Authorization: `Bearer ${state.token}` },
            signal: AbortSignal.timeout(10000),
        });
        if (res.status === 401) {
            unauthorized = true;
            console.log("billing: unknown (not logged in)");
        } else if (res.status === 403) {
            console.log("billing: Subscription ended. Subscribe at localagents.link");
        } else if (!res.ok) {
            console.log(`billing: unknown (http ${res.status})`);
        } else {
            const body = (await res.json()) as {
                data?: { active?: boolean; daysLeft?: number | null; cancelAtPeriodEnd?: boolean; currentPeriodEnd?: string | null };
            };
            if (body.data?.active) {
                if (body.data.cancelAtPeriodEnd && body.data.currentPeriodEnd) {
                    const end = new Date(body.data.currentPeriodEnd);
                    const date = Number.isNaN(end.getTime()) ? "period end" : end.toISOString().slice(0, 10);
                    console.log(`billing: Pro, cancels at ${date}`);
                } else {
                    console.log("billing: Pro");
                }
            } else if (body.data?.daysLeft === 0) {
                console.log("billing: Subscription ended. Subscribe at localagents.link");
            } else if (typeof body.data?.daysLeft === "number") {
                console.log(`billing: Trial, ${body.data.daysLeft} days left`);
            }
        }
    } catch {
        console.log("billing: unknown (cloud unreachable)");
    }
    if (unauthorized) {
        console.log("hint: this device is no longer signed in. run `localagents login` to reconnect.");
    }
}

async function onDiagnosticSessions(): Promise<void> {
    const server = await ensureServer();
    const body = (await apiGet(server, "/session")) as { data?: SessionRow[] } | SessionRow[];
    const sessions = Array.isArray(body) ? body : (body.data ?? []);
    for (const s of sessions) {
        console.log(`${s.id}\t${s.title ?? s.outcome ?? "(untitled)"}`);
    }
    console.log(`total: ${sessions.length}`);
}

async function onManagedSessions(): Promise<void> {
    await ensureAuth();
    const shares = await listShares();
    if (shares.length === 0) {
        console.log("No shared sessions on the server.");
        return;
    }
    for (const share of shares) {
        if (share.encryptionMode === "private" && !share.title) {
            const title = await getPrivateShareTitle(share);
            if (title) {
                share.title = title;
            }
        }
    }
    const labelOf = (share: (typeof shares)[number]): string => {
        const badge = share.encryptionMode === "private" ? "[Private]" : "[Standard]";
        return `${badge} ${share.title ?? share.sessionId.slice(0, 12)} · ${share.sessionId.slice(0, 12)}`;
    };
    if (!process.stdin.isTTY) {
        for (const share of shares) {
            console.log(labelOf(share));
        }
        return;
    }
    console.log("Shared sessions:");
    console.log("  ↑/↓ move · enter select · esc cancel");
    const picked = await radioPick(shares.map(labelOf), 0);
    if (picked === null) {
        return;
    }
    const share = shares[picked];
    const title = share.title ?? share.sessionId.slice(0, 12);
    console.log(`\n${title}`);
    const menuPicked = await radioPick(["Remove from server", "Back"], 1);
    if (menuPicked !== 0) {
        return;
    }
    const answer = await askTyped(
        `Remove "${title}" from the server?\nThe local session stays on this PC. [y/N]: `,
    );
    if (!/^y(es)?$/i.test(answer.trim())) {
        console.log("Canceled.");
        return;
    }
    await removeSharedSession(share.sessionId);
    removeSessionKey(share.sessionId);
    invalidateSharedCache();
    console.log("Removed from the server. The local session stays on this PC.");
}

async function onLogin(): Promise<void> {
    const { createServer } = await import("node:http");
    const { exec } = await import("node:child_process");
    const { platform } = await import("node:os");
    const { stableDeviceId, writeState, hostInfo, baseUrl, readState } = await import("./device.js");
    const existing = readState();
    if (existing?.token) {
        try {
            const check = await fetch(`${baseUrl()}/api/daemon/whoami`, {
                headers: { Authorization: `Bearer ${existing.token}` },
                signal: AbortSignal.timeout(10000),
            });
            if (check.ok) {
                let email: string | null = null;
                try {
                    const who = (await check.json()) as { data?: { email?: string | null } };
                    email = who.data?.email ?? null;
                } catch {
                    // id로 표시
                }
                console.log(`already logged in${email ? ` as ${email}` : ""}. run \`localagents logout\` first to switch.`);
                return;
            }
        } catch {
            // 죽은 토큰이면 재로그인 진행
        }
    }
    const deviceId = stableDeviceId();
    const host = hostInfo();
    const state = Math.random().toString(36).slice(2, 10);
    const received = await new Promise<{ token: string }>((resolve, reject) => {
        const server = createServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (url.pathname !== "/callback") {
                res.writeHead(404);
                res.end();
                return;
            }
            const token = url.searchParams.get("token") ?? "";
            const returned = url.searchParams.get("state") ?? "";
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("Connected. You can close this tab and return to the terminal.");
            server.close();
            if (returned !== state || token.length === 0) {
                reject(new Error("invalid callback. try again"));
                return;
            }
            resolve({ token });
        });
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : 0;
            const base = baseUrl().replace(/\/$/, "");
            const params = new URLSearchParams({
                device: deviceId,
                port: String(port),
                state,
                label: host.label,
                platform: host.platform,
                hostname: host.hostname,
            });
            // 사전 포장. 브라우저 주소창에 평문이 일순도 안 뜨게 한다. 실패하면 평문 폴백.
            fetch(`${base}/api/pairing/pack`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    device: deviceId,
                    port: String(port),
                    state,
                    label: host.label,
                    platform: host.platform,
                    hostname: host.hostname,
                }),
                signal: AbortSignal.timeout(10000),
            })
                .then(async (res) => {
                    if (!res.ok) {
                        return null;
                    }
                    const packed = (await res.json()) as { data?: { data?: string } };
                    return packed.data?.data ?? null;
                })
                .catch(() => null)
                .then((data) => {
                    const target = data
                        ? `${base}/api/pairing/begin?data=${encodeURIComponent(data)}`
                        : `${base}/api/pairing/begin?${params.toString()}`;
                    const opener =
                        platform() === "darwin" ? "open" : platform() === "win32" ? "start" : "xdg-open";
                    exec(`${opener} "${target}"`);
                    console.log("opened browser. approve this device, then return here.");
                    console.log(`if the browser did not open, visit:\n${target}`);
                });
        });
        setTimeout(() => {
            server.close();
            reject(new Error("timed out waiting for browser. try again"));
        }, 5 * 60 * 1000).unref?.();
    }).catch((err: unknown) => {
        throw err;
    });
    const who = await fetch(`${baseUrl()}/api/daemon/whoami`, {
        headers: { Authorization: `Bearer ${received.token}` },
        signal: AbortSignal.timeout(10000),
    });
    if (!who.ok) {
        throw new Error(`whoami rejected: ${who.status}`);
    }
    const body = (await who.json()) as { data?: { userId?: string } };
    const userId = body.data?.userId;
    if (!userId) {
        throw new Error("whoami returned no user");
    }
    writeState({ deviceId, userId, token: received.token });
    console.log(`logged in: ${deviceId} (${host.label})`);
    // 첫 동기화. 웹에 세션이 바로 뜨게 한다. 실패해도 로그인은 유효하다.
    try {
        await onHeartbeat();
        const syncedServer = await ensureServer();
        const sessions = await syncSessions(syncedServer, true);
        console.log(`Done: ${sessions.sessions} sessions found.`);
    } catch (err) {
        console.error(`initial sync failed: ${err instanceof Error ? err.message : err}`);
    }
    // OpenCode 플러그인. 있으면 이벤트 기반 즉시 동기화가 동작한다.
    // 서비스를 건너뛰어도 플러그인은 설치한다 (터미널에서 run 하는 사용자도 혜택).
    const plugin = installPlugin();
    if (!plugin.ok) {
        console.log(`opencode plugin was not installed: ${plugin.message}`);
    }
    // 백그라운드 상주 등록. 실패해도 로그인은 유효하다 (초기 sync는 이미 끝났다).
    if (process.argv.includes("--no-service")) {
        console.log("background service skipped (--no-service).");
        return;
    }
    const service = installService();
    if (service.ok) {
        console.log(`${service.message}. keeps syncing after you close the terminal.`);
        console.log("to remove: localagents uninstall");
    } else {
        console.log(`background service was not installed: ${service.message}`);
        console.log("fix later with: localagents service install");
    }
}

async function onFork(sessionID: string | undefined): Promise<void> {
    if (!sessionID) {
        throw new Error("usage: localagents fork <session-id>");
    }
    const server = await ensureServer();
    const id = await forkAndRegister(server, sessionID);
    console.log(`forked: ${id}`);
}

async function onSync(): Promise<void> {
    const server = await ensureServer();
    const result = await pushPending(server);
    console.log(`approvals: ${result.open} open`);
}

async function onSyncModels(): Promise<void> {
    const server = await ensureServer();
    const result = await syncCatalog(server);
    console.log(`catalog: ${result.models} models, ${result.agents} agents`);
}

async function onSyncSessions(): Promise<void> {
    const server = await ensureServer();
    const result = await syncSessions(server);
    console.log(`sessions: ${result.sessions}`);
}

async function onDoctor(): Promise<void> {
    const lines: string[] = [];
    try {
        const server = await requireServer();
        lines.push(`server: ok (${server.url}${server.version ? ` v${server.version}` : ""})`);
        try {
            const sessions = (await apiGet(server, "/session")) as { data?: unknown[] } | unknown[];
            const count = Array.isArray(sessions) ? sessions.length : (sessions.data?.length ?? 0);
            lines.push(`sessions: ok (${count})`);
        } catch (err) {
            lines.push(`sessions: FAIL (${err instanceof Error ? err.message : err})`);
        }
    } catch (err) {
        lines.push(`server: FAIL (${err instanceof Error ? err.message : err})`);
    }
    try {
        const state = readState();
        lines.push(state ? `state: ok (${state.deviceId})` : "state: FAIL (not registered)");
    } catch (err) {
        lines.push(`state: FAIL (${err instanceof Error ? err.message : err})`);
    }
    try {
        const state = readState();
        if (!state?.token) {
            lines.push("cloud: FAIL (no device token)");
        } else {
            const res = await fetch(`${baseUrl()}/api/daemon/heartbeat`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.token}` },
                body: JSON.stringify({}),
                signal: AbortSignal.timeout(10000),
            });
            lines.push(res.ok ? "cloud: ok (api)" : `cloud: FAIL (${res.status})`);
        }
    } catch (err) {
        lines.push(`cloud: FAIL (${err instanceof Error ? err.message : err})`);
    }
    for (const line of lines) {
        console.log(line);
    }
}
let updateWarned = false;

// "1.2.3" 형태 비교. 형식이 다르면 false(경고하지 않음).
function isOlder(current: string, minimum: string): boolean {
    const a = current.split(".").map((n) => Number(n));
    const b = minimum.split(".").map((n) => Number(n));
    if (a.some((n) => Number.isNaN(n)) || b.some((n) => Number.isNaN(n))) {
        return false;
    }
    for (let i = 0; i < 3; i++) {
        const x = a[i] ?? 0;
        const y = b[i] ?? 0;
        if (x !== y) {
            return x < y;
        }
    }
    return false;
}

async function onHeartbeat(quiet = false): Promise<number> {
    const state = readState();
    if (!state) {
        throw new Error("not registered. run `localagents login` first");
    }
    if (!state.token) {
        throw new Error("no device token. run `localagents login` again");
    }
    const host = hostInfo();
    const res = await fetch(`${baseUrl()}/api/daemon/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.token}` },
        body: JSON.stringify({ platform: host.platform, hostname: host.hostname, label: host.label }),
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
        throw new Error(`heartbeat rejected: ${res.status}`);
    }
    const body = (await res.json()) as { data?: { intervalSec?: number; minVersion?: string } };
    const intervalSec = body.data?.intervalSec;
    const minVersion = body.data?.minVersion;
    if (minVersion && isOlder(VERSION, minVersion) && !updateWarned) {
        updateWarned = true;
        console.log(
            `update required: ${VERSION} is older than ${minVersion}. run: npx localagents@latest login`,
        );
    }
    if (!quiet) {
        console.log(`heartbeat: ${state.deviceId} (${host.label}) via api`);
    }
    return typeof intervalSec === "number" && intervalSec > 0 ? intervalSec : 1800;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function onRun(): Promise<void> {
    let stopping = false;
    const stop = () => {
        stopping = true;
        shutdownPrompts();
        shutdownLinkPrompts();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    // 미로그인 대기. crash-loop 대신 login을 기다린다.
    let state = readState();
    while (!stopping && (!state || !state.token)) {
        console.log("run: waiting for `localagents login`...");
        const deadline = Date.now() + 30000;
        while (!stopping && Date.now() < deadline) {
            await sleep(Math.min(1000, deadline - Date.now()));
        }
        state = readState();
    }
    if (stopping || !state?.token) {
        return;
    }
    console.log(`run: device=${state.deviceId}`);
    let intervalSec = 1800;
    let lastSlow = 0;
    // 구독 게이트에 막힌 상태. 403이 반복되면 안내를 한 번만 하고 폴링 간격을 늘린다.
    let blocked = false;
    let blockedNotice = false;
    const isBlocked = (err: unknown): boolean => /\b403\b/.test(err instanceof Error ? err.message : String(err));
    const noteBlocked = (): void => {
        blocked = true;
        if (!blockedNotice) {
            blockedNotice = true;
            console.log("subscription ended. syncing paused. subscribe at localagents.link");
        }
    };
    let owned: ManagedServer | null = null;
    try {
        owned = await ensureServer();
        if (owned.child) {
            console.log(`run: spawned server at ${owned.url}`);
        }
    } catch (err) {
        console.error(`server ensure failed: ${err instanceof Error ? err.message : err}`);
    }
    // 공유 세션 raw 동기화. 이벤트가 몰리면 400ms 안에서 한 번만 실행한다.
    let sharedSyncTimer: ReturnType<typeof setTimeout> | null = null;
    let linkRestartTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleLinkRestart = (): void => {
        if (linkRestartTimer) {
            clearTimeout(linkRestartTimer);
        }
        linkRestartTimer = setTimeout(() => {
            linkRestartTimer = null;
            autoRestartOpenCode();
        }, 1_500);
    };
    // 프로세스 시작 후 첫 동기화에서 최근 200행을 복구한다.
    let repairPending = true;
    const scheduleSharedSync = (reason: string): void => {
        if (sharedSyncTimer) {
            clearTimeout(sharedSyncTimer);
        }
        sharedSyncTimer = setTimeout(() => {
            sharedSyncTimer = null;
            void (async () => {
                try {
                    const result = await syncShared(repairPending ? { repairLimit: 200 } : undefined);
                    repairPending = false;
                    for (const item of result.applied) {
                        queueNotice(item.sessionId, item.messages);
                        queueRestartPrompt(item.messages);
                        console.log(`sync(${reason}): ${item.title ?? item.sessionId.slice(0, 12)} +${item.messages}`);
                    }
                } catch {
                    // 다음 주기가 잡는다.
                }
            })();
        }, 400);
    };
    // 알림 버스 구독. 폴링은 안전망으로 그대로 두고 즉시성만 더한다.
    const stopSubscription = startSubscription((event: BusEvent) => {
        if (event.kind === "log") {
            scheduleSharedSync("ws");
            return;
        }
        if (event.kind === "link-changed") {
            invalidateSharedCache();
            scheduleSharedSync("link");
            return;
        }
        if (event.kind === "link-finished") {
            invalidateSharedCache();
            scheduleSharedSync("link");
            const state = readState();
            if (state?.deviceId && event.from === state.deviceId) {
                scheduleLinkRestart();
            }
            return;
        }
        if (event.kind === "command") {
            void pollCommands().catch(() => undefined);
            return;
        }
        if (event.kind === "link-request" || event.kind === "link-resolved") {
            void pollLinkPrompts().catch(() => undefined);
        }
    });
    void pollLinkPrompts().catch(() => undefined);
    let fastTick = 0;
    while (!stopping) {
        const now = Date.now();
        // 느린 층: 플랜 주기. heartbeat·거울·카탈로그·안전망. 무겁다.
        if (now - lastSlow >= intervalSec * 1000) {
            lastSlow = now;
            try {
                intervalSec = await onHeartbeat();
            } catch (err) {
                console.error(`heartbeat failed: ${err instanceof Error ? err.message : err}`);
            }
            try {
                const server = await ensureServer();
                await pushPending(server);
                await syncSessions(server);
                await syncCatalog(server);
                blocked = false;
                blockedNotice = false;
            } catch (err) {
                if (isBlocked(err)) {
                    noteBlocked();
                } else {
                    console.error(`sync failed: ${err instanceof Error ? err.message : err}`);
                }
            }
            console.log(`run: slow done, next in ${intervalSec}s`);
        }
        // 빠른 층: 10초. 하트비트·스풀 비우기 + 명령 가져오기. presence는 플랜 주기와 분리한다.
        // (동기화 30분마다만 뛰면 2분 기준 온라인 표시가 항상 꺼진다.)
        try {
            intervalSec = await onHeartbeat(true);
        } catch (err) {
            console.error(`heartbeat failed: ${err instanceof Error ? err.message : err}`);
        }
        try {
            await pollCommands();
        } catch (err) {
            if (isBlocked(err)) {
                noteBlocked();
            } else {
                console.error(`poll failed: ${err instanceof Error ? err.message : err}`);
            }
        }
        void pollLinkPrompts().catch(() => undefined);
        // 공유 세션은 30초에 한 번 안전망으로 동기화한다 (WS 이벤트가 오면 즉시 앞당긴다).
        fastTick += 1;
        if (fastTick % 3 === 0) {
            scheduleSharedSync("poll");
        }
        // 막힌 상태에서는 요청을 줄인다 (하트비트는 유지해 온라인 표시는 계속).
        const deadline = Date.now() + (blocked ? 60000 : 10000);
        while (!stopping && Date.now() < deadline) {
            await sleep(Math.min(1000, deadline - Date.now()));
        }
    }
    stopSubscription();
    shutdownPrompts();
    shutdownLinkPrompts();
    if (sharedSyncTimer) {
        clearTimeout(sharedSyncTimer);
    }
    if (linkRestartTimer) {
        clearTimeout(linkRestartTimer);
    }
    try {
        await onHeartbeat();
    } catch {
        // best-effort flush only
    }
    // 항시 서버는 죽이지 않는다. 다음 run이 이어쓴다.
    console.log("run: stopped");
    // WebSocket 등 남은 핸들이 이벤트 루프를 잡아 서비스 재시작을 지연시키지 않게 한다.
    process.exit(0);
}

// Node 22.13 미만은 node:sqlite를 쓸 수 없다. 명령을 실행하기 전에 한 번에 알려준다
// (명령마다 다른 에러로 죽는 것보다 낫다).
function checkNodeVersion(): boolean {
    const [major, minor] = process.versions.node.split(".").map((n) => Number(n));
    if (major > 22 || (major === 22 && minor >= 13)) {
        return true;
    }
    console.error(
        `localagents requires Node 22.13 or newer (found ${process.version}).\n` +
            "Node 20 and older are end-of-life. Install Node 22 LTS or newer: https://nodejs.org",
    );
    return false;
}

const VERSION: string = (() => {
    try {
        const raw = readFileSync(join(__dirname, "..", "package.json"), "utf8");
        const parsed = JSON.parse(raw) as { version?: unknown };
        return typeof parsed.version === "string" ? parsed.version : "0.0.0";
    } catch {
        return "0.0.0";
    }
})();

function printUsage(): void {
    console.log(`localagents ${VERSION}

Sync OpenCode sessions across your computers.

Usage:
  localagents <command>

Commands:
  login       Connect this PC (opens the browser, installs background sync)
  logout      Revoke this device and stop background sync
  status      Show device, OpenCode server, last sync, pending commands, plan
  whoami      Show the signed-in account
  share       Start sharing a session (upload once, then auto-sync)
  link        Link this PC to a shared session (download once, then auto-sync)
              link [sessionId] [--dir <path>]
  approve     Approve a pending PC link request
  sessions    Manage shared sessions on the server (remove)
  devices     Manage approved PCs for Private sessions
  recover     Restore Private sessions with your recovery password
  uninstall   Remove the background service, files and saved state

Options:
  -h, --help      Show this help
  -v, --version   Show the version

Environment:
  LOCALAGENTS_BASE_URL   Server to connect to (default: https://localagents.link)
  OPENCODE_SERVER_URL    Attach to a specific OpenCode server instead of auto-discovering

Docs: https://localagents.link
`);
}

async function main(): Promise<void> {
    if (!checkNodeVersion()) {
        process.exitCode = 1;
        return;
    }
    const args = process.argv.slice(2).filter((a) => a !== "--jaeholee");
    const cmd = args[0];
    if (cmd === "-h" || cmd === "--help" || cmd === "help") {
        printUsage();
        return;
    }
    if (cmd === "-v" || cmd === "--version" || cmd === "version") {
        console.log(VERSION);
        return;
    }
    const advanced = new Set([
        "diag-sessions",
        "heartbeat",
        "sync",
        "fork",
        "sync-models",
        "sync-sessions",
        "poll",
    ]);
    // 숨김 진단 명령. 플래그 없이 치면 없는 명령으로 보인다. run은 unit이 쓰니 예외.
    if (cmd && advanced.has(cmd) && !process.argv.includes("--jaeholee")) {
        console.log(`unknown command: ${cmd}`);
        console.log("run `localagents --help` for usage.");
        process.exitCode = 1;
        return;
    }
    if (cmd === "status") {
        await onStatus();
    } else if (cmd === "logout") {
        await onLogout();
    } else if (cmd === "uninstall") {
        await onUninstall();
    } else if (cmd === "service") {
        const sub = args[1];
        if (sub === "install") {
            await onServiceInstall();
        } else {
            console.log("usage: localagents service install");
            process.exitCode = 1;
        }
    } else if (cmd === "whoami") {
        await onWhoami();
    } else if (cmd === "sessions" || cmd === "diag-sessions") {
        if (cmd === "sessions") {
            await onManagedSessions();
        } else {
            await onDiagnosticSessions();
        }
    } else if (cmd === "login") {
        await onLogin();
    } else if (cmd === "heartbeat") {
        await onHeartbeat();
    } else if (cmd === "sync") {
        await onSync();
    } else if (cmd === "fork") {
        await onFork(args[1]);
    } else if (cmd === "sync-models") {
        await onSyncModels();
    } else if (cmd === "sync-sessions") {
        await onSyncSessions();
    } else if (cmd === "share") {
        await onShare(args[1]);
    } else if (cmd === "link") {
        const rest = args.slice(1);
        let dir: string | undefined;
        const kept: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            if (rest[i] === "--dir") {
                dir = rest[i + 1];
                i += 1;
                continue;
            }
            kept.push(rest[i]);
        }
        await onLink(kept[0], dir);
    } else if (cmd === "approve") {
        await onApprove();
    } else if (cmd === "devices") {
        await onDevices();
    } else if (cmd === "recover") {
        await onRecover();
    } else if (cmd === "run") {
        await onRun();
    } else if (cmd === "poll") {
        await pollCommands();
    } else {
        if (cmd) {
            console.log(`unknown command: ${cmd}`);
        }
        console.log("run `localagents --help` for usage.");
        process.exitCode = 1;
    }
    // 1회성 명령이 띄운 서버는 함께 내린다. run은 스스로 관리한다.
    if (cmd !== "run") {
        killOwned();
    }
}

main().catch((err: unknown) => {
    console.error(`\n${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
});
