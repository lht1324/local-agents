import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { envSuffix, stateDir } from "./device";
import { fromBase64Url, generateSeed, toBase64Url } from "./e2ee";

// 로컬 E2EE 키 저장소. v1은 파일 0600, 디렉터리 0700.
// 파일은 서버 환경(prod/dev)별로 분리한다. logout해도 유지하고 uninstall에서 지운다.

interface StoredDevice {
    seed: string;
}

export interface StoredSessionKey {
    shareId: string;
    shareEpoch: number;
    keyVersion: number;
    key: string;
}

interface StoreFile {
    v: 1;
    devices: Record<string, StoredDevice>;
    sessions: Record<string, StoredSessionKey>;
}

export interface SessionKeyRecord {
    shareId: string;
    shareEpoch: number;
    keyVersion: number;
    key: Uint8Array;
}

function storeDir(): string {
    return join(stateDir(), `e2ee${envSuffix()}`);
}

function storePath(): string {
    return join(storeDir(), "keys.json");
}

function ensureStoreDir(): void {
    const dir = storeDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        chmodSync(dir, 0o700);
    } catch {
        // Windows 등 chmod 미지원 환경은 무시
    }
}

function emptyStore(): StoreFile {
    return { v: 1, devices: {}, sessions: {} };
}

function readStore(): StoreFile {
    const path = storePath();
    if (!existsSync(path)) {
        return emptyStore();
    }
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<StoreFile>;
    if (raw.v !== 1 || typeof raw.devices !== "object" || raw.devices === null || typeof raw.sessions !== "object" || raw.sessions === null) {
        throw new Error("invalid E2EE key store");
    }
    return {
        v: 1,
        devices: raw.devices as Record<string, StoredDevice>,
        sessions: raw.sessions as Record<string, StoredSessionKey>,
    };
}

function writeStore(store: StoreFile): void {
    ensureStoreDir();
    const path = storePath();
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify(store, null, 2), { mode: 0o600 });
    try {
        chmodSync(temp, 0o600);
    } catch {
        // Windows 등 chmod 미지원 환경은 무시
    }
    renameSync(temp, path);
}

export function getDeviceSeed(deviceId: string): Uint8Array | null {
    const store = readStore();
    const value = store.devices[deviceId]?.seed;
    if (!value) {
        return null;
    }
    const seed = fromBase64Url(value);
    if (seed.byteLength !== 32) {
        throw new Error("invalid stored device seed");
    }
    return seed;
}

export function ensureDeviceSeed(deviceId: string): Uint8Array {
    const existing = getDeviceSeed(deviceId);
    if (existing) {
        return existing;
    }
    const seed = generateSeed();
    const store = readStore();
    store.devices[deviceId] = { seed: toBase64Url(seed) };
    writeStore(store);
    return seed;
}

export function getSessionKey(sessionId: string): SessionKeyRecord | null {
    const store = readStore();
    const row = store.sessions[sessionId];
    if (!row) {
        return null;
    }
    const key = fromBase64Url(row.key);
    if (
        typeof row.shareId !== "string" ||
        !Number.isInteger(row.shareEpoch) ||
        !Number.isInteger(row.keyVersion) ||
        key.byteLength !== 32
    ) {
        throw new Error("invalid stored session key");
    }
    return {
        shareId: row.shareId,
        shareEpoch: row.shareEpoch,
        keyVersion: row.keyVersion,
        key,
    };
}

export function setSessionKey(sessionId: string, record: SessionKeyRecord): void {
    if (record.key.byteLength !== 32) {
        throw new Error("session key must be 32 bytes");
    }
    const store = readStore();
    store.sessions[sessionId] = {
        shareId: record.shareId,
        shareEpoch: record.shareEpoch,
        keyVersion: record.keyVersion,
        key: toBase64Url(record.key),
    };
    writeStore(store);
}

export function removeSessionKey(sessionId: string): void {
    const store = readStore();
    if (!store.sessions[sessionId]) {
        return;
    }
    delete store.sessions[sessionId];
    writeStore(store);
}

export function clearE2eeStore(): void {
    rmSync(storeDir(), { recursive: true, force: true });
}
