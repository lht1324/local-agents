import { createHmac } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { getServerEnv } from "../../lib/env";

// 세션 본문(DO SQLite)만 암호화한다.
// - 워크 커가 가진 SESSION_DATA_KEY(master)에서 userId별 AES-256-GCM 키를 파생한다.
// - 저장 형식: lae1:<flags>:<iv>:<ciphertext+tag> (base64url)
//   flags: "-" 평문, "g" gzip 압축 후 암호화
// - prefix가 없는 값은 기존 평문으로 간주해 그대로 돌려준다 (점진 마이그레이션).
// - AAD에 userId/context를 묶어 다른 행/세션으로의 바꿔치기를 막는다.
//
// 주의: 이 방식은 Worker가 키를 가지므로 DB 직접 조회/덤프는 막지만
// Cloudflare/Worker secret 접근까지 막지는 못한다.

const PREFIX = "lae1:";
const GZIP_THRESHOLD = 512;
const IV_BYTES = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const keyCache = new Map<string, Promise<CryptoKey>>();

function bytesToBase64Url(bytes: Uint8Array): string {
    let binary = "";
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(value: string): Uint8Array {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

function masterSecret(): Uint8Array {
    const raw = getServerEnv().SESSION_DATA_KEY;
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
        throw new Error("SESSION_DATA_KEY is not set (64 hex chars)");
    }
    return new Uint8Array(Buffer.from(raw, "hex"));
}

function userKey(userId: string): Promise<CryptoKey> {
    const cached = keyCache.get(userId);
    if (cached) {
        return cached;
    }
    const promise = (async () => {
        // master secret에서 유저별 32바이트 키를 HMAC-SHA256으로 파생한다.
        // 같은 master를 모든 행에 직접 쓰지 않아 유저별로 키가 분리된다.
        const derived = createHmac("sha256", masterSecret())
            .update(`localagents-session-data-v1:${userId}`)
            .digest();
        return crypto.subtle.importKey("raw", new Uint8Array(derived), { name: "AES-GCM" }, false, [
            "encrypt",
            "decrypt",
        ]);
    })();
    keyCache.set(userId, promise);
    promise.catch(() => keyCache.delete(userId));
    return promise;
}

function aadBytes(userId: string, context: string): Uint8Array {
    return encoder.encode(`lae1|${userId}|${context}`);
}

export async function encryptSessionText(userId: string, context: string, text: string): Promise<string> {
    const raw = encoder.encode(text);
    let payload: Uint8Array = raw;
    let flags = "-";
    if (raw.byteLength >= GZIP_THRESHOLD) {
        const compressed = new Uint8Array(gzipSync(raw));
        // 압축 헤더/태그 오버헤드를 감안해 실제로 줄어들 때만 쓴다.
        if (compressed.byteLength + 16 < raw.byteLength) {
            payload = compressed;
            flags = "g";
        }
    }
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const key = await userKey(userId);
    const encrypted = await crypto.subtle.encrypt(
        {
            name: "AES-GCM",
            iv,
            additionalData: aadBytes(userId, context),
            tagLength: 128,
        },
        key,
        payload,
    );
    return `${PREFIX}${flags}:${bytesToBase64Url(iv)}:${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptSessionText(userId: string, context: string, text: string): Promise<string> {
    if (!text.startsWith(PREFIX)) {
        return text;
    }
    const rest = text.slice(PREFIX.length);
    const parts = rest.split(":");
    if (parts.length !== 3) {
        // prefix는 있지만 형식이 아니면 기존 평문으로 간주한다.
        return text;
    }
    const [flags, ivPart, cipherPart] = parts;
    if (flags !== "-" && flags !== "g") {
        return text;
    }
    const iv = base64UrlToBytes(ivPart);
    const cipher = base64UrlToBytes(cipherPart);
    if (iv.byteLength !== IV_BYTES || cipher.byteLength < 16) {
        throw new Error("invalid encrypted session row");
    }
    const key = await userKey(userId);
    const plain = await crypto.subtle.decrypt(
        {
            name: "AES-GCM",
            iv,
            additionalData: aadBytes(userId, context),
            tagLength: 128,
        },
        key,
        cipher,
    );
    let bytes = new Uint8Array(plain);
    if (flags === "g") {
        bytes = new Uint8Array(gunzipSync(bytes));
    }
    return decoder.decode(bytes);
}

export function messageContext(sessionId: string, messageId: string, type: string): string {
    return `msg:${sessionId}:${messageId}:${type}`;
}

export function partContext(sessionId: string, messageId: string, ordinal: number, type: string): string {
    return `part:${sessionId}:${messageId}:${ordinal}:${type}`;
}

export function stateContext(sessionId: string, field: string): string {
    return `state:${sessionId}:${field}`;
}
