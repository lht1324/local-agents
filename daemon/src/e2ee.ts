import {
    createCipheriv,
    createDecipheriv,
    createHash,
    createPrivateKey,
    createPublicKey,
    diffieHellman,
    generateKeyPairSync,
    hkdfSync,
    randomBytes,
    randomUUID,
    sign,
    verify,
    type KeyObject,
} from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { argon2idAsync } from "@noble/hashes/argon2.js";

// Private Session E2EE의 로컬 암호 모듈.
// 문서: docs/e2ee-protocol.md 3·4·6절.
//
// - 시드 하나에서 X25519(암호화)와 Ed25519(서명) 키를 HKDF로 파생한다.
// - 내용은 AES-256-GCM, 키 봉투는 X25519+HKDF+AES-256-GCM을 쓴다.
// - 파생한 개인키/내용 키는 로컬 밖으로 보내지 않는다.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const CRYPTO_VERSION = 1;
export const BASE64URL_ALPHABET = /^[A-Za-z0-9_-]*$/;

export const DEVICE_ENC_DOMAIN = "localagents/e2ee/device-enc/v1";
export const DEVICE_SIGN_DOMAIN = "localagents/e2ee/device-sign/v1";
export const RECOVERY_ENC_DOMAIN = "localagents/e2ee/recovery-enc/v1";
export const RECOVERY_SIGN_DOMAIN = "localagents/e2ee/recovery-sign/v1";
export const ROW_AAD_DOMAIN = "localagents/e2ee/row/v1";
export const ENVELOPE_AAD_DOMAIN = "localagents/e2ee/envelope/v1";
export const RECOVERY_AAD_DOMAIN = "localagents/e2ee/recovery/v1";
export const ENVELOPE_HKDF_INFO = "localagents/e2ee/envelope/v1";

const CONTENT_PREFIX = "AES-256-GCM";
const ENVELOPE_ALG = "X25519-HKDF-SHA256-AES-256-GCM";
const GZIP_THRESHOLD = 512;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const SEED_BYTES = 32;
const SALT_BYTES = 16;

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface Argon2Params {
    m: number;
    t: number;
    p: number;
}

export const DEFAULT_ARGON2_PARAMS: Readonly<Argon2Params> = Object.freeze({
    m: 65536,
    t: 3,
    p: 1,
});

export const ARGON2_PARAM_LIMITS = Object.freeze({
    mMin: 8192,
    mMax: 262144,
    tMin: 1,
    tMax: 10,
    pMin: 1,
    pMax: 4,
});

export interface X25519KeySet {
    privateKey: KeyObject;
    publicKey: KeyObject;
    publicRaw: Uint8Array;
    publicKeyB64: string;
}

export interface Ed25519KeySet {
    privateKey: KeyObject;
    publicKey: KeyObject;
    publicRaw: Uint8Array;
    publicKeyB64: string;
}

export interface DerivedKeys {
    enc: X25519KeySet;
    sign: Ed25519KeySet;
}

export interface ContentCiphertext {
    v: 1;
    alg: typeof CONTENT_PREFIX;
    flags: "-" | "g";
    iv: string;
    ct: string;
}

export interface KeyEnvelope {
    v: 1;
    alg: typeof ENVELOPE_ALG;
    epk: string;
    iv: string;
    ct: string;
}

export interface RecoveryKdf {
    name: "argon2id";
    params: Argon2Params;
    salt: string;
}

export interface RecoveryWrap {
    alg: "AES-256-GCM";
    iv: string;
    ct: string;
}

export interface RecoveryRecord {
    v: 1;
    recovery_key_id: string;
    kdf: RecoveryKdf;
    wrap: RecoveryWrap;
    enc_pub: string;
    sign_pub: string;
}

export type RowKind = "message" | "part" | "state";

export interface RowAadInput {
    userId: string;
    sessionId: string;
    shareId: string;
    shareEpoch: number;
    keyVersion: number;
    kind: RowKind;
    id?: string;
    messageId?: string;
    ordinal?: number;
}

export interface EnvelopeAadInput {
    userId: string;
    sessionId: string;
    shareId: string;
    shareEpoch: number;
    keyVersion: number;
    recipientType: "device" | "recovery";
    recipientId: string;
    senderDeviceId: string;
}

export function toBase64Url(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("base64url");
}

export function fromBase64Url(value: string): Uint8Array {
    if (typeof value !== "string" || !BASE64URL_ALPHABET.test(value)) {
        throw new Error("invalid base64url value");
    }
    return new Uint8Array(Buffer.from(value, "base64url"));
}

function asBytes(value: Uint8Array | string): Uint8Array {
    return typeof value === "string" ? encoder.encode(value) : value;
}

function assertLength(bytes: Uint8Array, length: number, label: string): void {
    if (bytes.byteLength !== length) {
        throw new Error(`${label} must be ${length} bytes`);
    }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.byteLength !== b.byteLength) {
        return false;
    }
    let diff = 0;
    for (let index = 0; index < a.byteLength; index += 1) {
        diff |= a[index] ^ b[index];
    }
    return diff === 0;
}

// 결정적 JSON. 객체 키는 사전순 정렬, 공백 없음, UTF-8.
// 서명 대상과 AAD에는 항상 이 인코딩을 사용한다.
export function canonicalJson(value: unknown): string {
    if (value === null || typeof value === "boolean" || typeof value === "string") {
        return JSON.stringify(value);
    }
    if (typeof value === "number") {
        if (!Number.isFinite(value)) {
            throw new Error("canonical JSON does not allow non-finite numbers");
        }
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
    }
    if (typeof value === "object") {
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        const entries = keys.map((key) => {
            const entry = record[key];
            if (entry === undefined) {
                throw new Error("canonical JSON does not allow undefined values");
            }
            return `${JSON.stringify(key)}:${canonicalJson(entry)}`;
        });
        return `{${entries.join(",")}}`;
    }
    throw new Error("unsupported canonical JSON value");
}

export function canonicalBytes(value: unknown): Uint8Array {
    return encoder.encode(canonicalJson(value));
}

function hkdfSha256(ikm: Uint8Array, info: string, salt: Uint8Array = new Uint8Array(), length = 32): Uint8Array {
    const result = hkdfSync(
        "sha256",
        Buffer.from(ikm),
        Buffer.from(salt),
        Buffer.from(info, "utf8"),
        length,
    );
    return new Uint8Array(result);
}

function x25519PrivateKeyFromRaw(raw: Uint8Array): KeyObject {
    assertLength(raw, KEY_BYTES, "X25519 private key");
    return createPrivateKey({
        key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(raw)]),
        format: "der",
        type: "pkcs8",
    });
}

function x25519PublicKeyFromRaw(raw: Uint8Array): KeyObject {
    assertLength(raw, KEY_BYTES, "X25519 public key");
    return createPublicKey({
        key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(raw)]),
        format: "der",
        type: "spki",
    });
}

function ed25519PrivateKeyFromRaw(raw: Uint8Array): KeyObject {
    assertLength(raw, KEY_BYTES, "Ed25519 private key");
    return createPrivateKey({
        key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(raw)]),
        format: "der",
        type: "pkcs8",
    });
}

function ed25519PublicKeyFromRaw(raw: Uint8Array): KeyObject {
    assertLength(raw, KEY_BYTES, "Ed25519 public key");
    return createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]),
        format: "der",
        type: "spki",
    });
}

// raw 공개키(32바이트)로 KeyObject를 만든다. 서버에서 받은 공개키 검증용.
export function loadX25519PublicKey(raw: Uint8Array | string): KeyObject {
    return x25519PublicKeyFromRaw(typeof raw === "string" ? fromBase64Url(raw) : raw);
}

export function loadEd25519PublicKey(raw: Uint8Array | string): KeyObject {
    return ed25519PublicKeyFromRaw(typeof raw === "string" ? fromBase64Url(raw) : raw);
}

// 32바이트 raw 개인키로 KeyObject를 만든다. 테스트 벡터/복구 로컬 저장용.
export function loadX25519PrivateKey(raw: Uint8Array): KeyObject {
    return x25519PrivateKeyFromRaw(raw);
}

export function loadEd25519PrivateKey(raw: Uint8Array): KeyObject {
    return ed25519PrivateKeyFromRaw(raw);
}

function rawSpkiPublicKey(publicKey: KeyObject, prefix: Buffer, label: string): Uint8Array {
    const der = publicKey.export({ format: "der", type: "spki" });
    const bytes = Buffer.isBuffer(der) ? der : Buffer.from(der);
    if (bytes.byteLength !== prefix.byteLength + KEY_BYTES) {
        throw new Error(`${label} public key has unexpected length`);
    }
    if (!bytes.subarray(0, prefix.byteLength).equals(prefix)) {
        throw new Error(`${label} public key has unexpected DER prefix`);
    }
    return new Uint8Array(bytes.subarray(prefix.byteLength));
}

function deriveKeys(seed: Uint8Array, encDomain: string, signDomain: string): DerivedKeys {
    assertLength(seed, SEED_BYTES, "seed");

    const encRaw = hkdfSha256(seed, encDomain);
    const signRaw = hkdfSha256(seed, signDomain);

    const encPrivateKey = x25519PrivateKeyFromRaw(encRaw);
    const encPublicKey = createPublicKey(encPrivateKey);
    const encPublicRaw = rawSpkiPublicKey(encPublicKey, X25519_SPKI_PREFIX, "X25519");

    const signPrivateKey = ed25519PrivateKeyFromRaw(signRaw);
    const signPublicKey = createPublicKey(signPrivateKey);
    const signPublicRaw = rawSpkiPublicKey(signPublicKey, ED25519_SPKI_PREFIX, "Ed25519");

    return {
        enc: {
            privateKey: encPrivateKey,
            publicKey: encPublicKey,
            publicRaw: encPublicRaw,
            publicKeyB64: toBase64Url(encPublicRaw),
        },
        sign: {
            privateKey: signPrivateKey,
            publicKey: signPublicKey,
            publicRaw: signPublicRaw,
            publicKeyB64: toBase64Url(signPublicRaw),
        },
    };
}

export function deriveDeviceKeys(seed: Uint8Array): DerivedKeys {
    return deriveKeys(seed, DEVICE_ENC_DOMAIN, DEVICE_SIGN_DOMAIN);
}

export function deriveRecoveryKeys(seed: Uint8Array): DerivedKeys {
    return deriveKeys(seed, RECOVERY_ENC_DOMAIN, RECOVERY_SIGN_DOMAIN);
}

export function generateSeed(): Uint8Array {
    return new Uint8Array(randomBytes(SEED_BYTES));
}

export function generateContentKey(): Uint8Array {
    return new Uint8Array(randomBytes(KEY_BYTES));
}

export function x25519PublicRawFromPrivate(privateKey: KeyObject): Uint8Array {
    const publicKey = createPublicKey(privateKey);
    return rawSpkiPublicKey(publicKey, X25519_SPKI_PREFIX, "X25519");
}

export function ed25519PublicRawFromPrivate(privateKey: KeyObject): Uint8Array {
    const publicKey = createPublicKey(privateKey);
    return rawSpkiPublicKey(publicKey, ED25519_SPKI_PREFIX, "Ed25519");
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(bytes: Uint8Array): string {
    let output = "";
    let buffer = 0;
    let bits = 0;
    for (const byte of bytes) {
        buffer = (buffer << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            bits -= 5;
            output += BASE32_ALPHABET[(buffer >>> bits) & 31];
        }
    }
    if (bits > 0) {
        output += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
    }
    return output;
}

export interface LinkSasInput {
    requestId: string;
    userId: string;
    deviceId: string;
    encPub: string;
    signPub: string;
    ephemeralPub: string;
    nonce: string;
    baseRosterVersion: number;
    createdAt: number;
    expiresAt: number;
}

export function linkRequestSigningInput(input: Omit<LinkSasInput, "createdAt" | "expiresAt">): unknown {
    return {
        domain: "localagents/e2ee/link-request/v1",
        request_id: input.requestId,
        user_id: input.userId,
        device_id: input.deviceId,
        enc_pub: input.encPub,
        sign_pub: input.signPub,
        ephemeral_pub: input.ephemeralPub,
        nonce: input.nonce,
        base_roster_version: input.baseRosterVersion,
    };
}

export function computeLinkSas(input: LinkSasInput): string {
    const digest = createHash("sha256")
        .update(
            canonicalJson({
                domain: "localagents/e2ee/link-request/v1",
                request_id: input.requestId,
                user_id: input.userId,
                device_id: input.deviceId,
                enc_pub: input.encPub,
                sign_pub: input.signPub,
                ephemeral_pub: input.ephemeralPub,
                nonce: input.nonce,
                base_roster_version: input.baseRosterVersion,
                created_at: input.createdAt,
                expires_at: input.expiresAt,
            }),
        )
        .digest();
    const code = base32Encode(new Uint8Array(digest.subarray(0, 10)));
    return code.match(/.{1,4}/g)?.join(" ") ?? code;
}

export function rowAadBytes(input: RowAadInput): Uint8Array {
    const base = {
        domain: ROW_AAD_DOMAIN,
        user_id: input.userId,
        session_id: input.sessionId,
        share_id: input.shareId,
        share_epoch: input.shareEpoch,
        key_version: input.keyVersion,
        kind: input.kind,
    };
    if (input.kind === "message") {
        if (!input.id) {
            throw new Error("message AAD requires id");
        }
        return canonicalBytes({ ...base, id: input.id });
    }
    if (input.kind === "part") {
        if (!input.messageId || !Number.isInteger(input.ordinal) || (input.ordinal ?? -1) < 0) {
            throw new Error("part AAD requires messageId and ordinal");
        }
        return canonicalBytes({ ...base, message_id: input.messageId, ordinal: input.ordinal });
    }
    return canonicalBytes(base);
}

export function envelopeAadBytes(input: EnvelopeAadInput): Uint8Array {
    return canonicalBytes({
        domain: ENVELOPE_AAD_DOMAIN,
        user_id: input.userId,
        session_id: input.sessionId,
        share_id: input.shareId,
        share_epoch: input.shareEpoch,
        key_version: input.keyVersion,
        recipient_type: input.recipientType,
        recipient_id: input.recipientId,
        sender_device_id: input.senderDeviceId,
    });
}

export interface EncryptContentOptions {
    iv?: Uint8Array;
    // 기본은 큰 입력을 자동 gzip 압축해 flags="g"로 표시한다.
    compress?: boolean;
}

export function encryptContent(
    key: Uint8Array,
    plaintext: Uint8Array | string,
    aad: Uint8Array | string,
    options: EncryptContentOptions = {},
): string {
    assertLength(key, KEY_BYTES, "content key");
    const raw = Buffer.from(asBytes(plaintext));
    let payload: Buffer = raw;
    let flags: "-" | "g" = "-";
    if (options.compress !== false && raw.byteLength >= GZIP_THRESHOLD) {
        const compressed = gzipSync(raw);
        // 태그/헤더 오버헤드를 감안해 실제로 줄어들 때만 쓴다.
        if (compressed.byteLength + 16 < raw.byteLength) {
            payload = compressed;
            flags = "g";
        }
    }
    const iv = options.iv ? new Uint8Array(options.iv) : new Uint8Array(randomBytes(IV_BYTES));
    assertLength(iv, IV_BYTES, "content iv");
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
    cipher.setAAD(Buffer.from(asBytes(aad)));
    const encrypted = Buffer.concat([cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
    const envelope: ContentCiphertext = {
        v: 1,
        alg: CONTENT_PREFIX,
        flags,
        iv: toBase64Url(iv),
        ct: toBase64Url(encrypted),
    };
    return JSON.stringify(envelope);
}

export function parseContentCiphertext(sealed: string): ContentCiphertext {
    let parsed: unknown;
    try {
        parsed = JSON.parse(sealed);
    } catch {
        throw new Error("invalid content ciphertext JSON");
    }
    if (!parsed || typeof parsed !== "object") {
        throw new Error("invalid content ciphertext");
    }
    const value = parsed as Partial<ContentCiphertext>;
    if (
        value.v !== 1 ||
        value.alg !== CONTENT_PREFIX ||
        (value.flags !== "-" && value.flags !== "g") ||
        typeof value.iv !== "string" ||
        typeof value.ct !== "string"
    ) {
        throw new Error("invalid content ciphertext fields");
    }
    return value as ContentCiphertext;
}

export function decryptContent(key: Uint8Array, sealed: string, aad: Uint8Array | string): Uint8Array {
    assertLength(key, KEY_BYTES, "content key");
    const value = parseContentCiphertext(sealed);
    const iv = fromBase64Url(value.iv);
    const ct = Buffer.from(fromBase64Url(value.ct));
    assertLength(iv, IV_BYTES, "content iv");
    if (ct.byteLength < 16) {
        throw new Error("content ciphertext is too short");
    }
    const payload = ct.subarray(0, ct.byteLength - 16);
    const tag = ct.subarray(ct.byteLength - 16);
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
    decipher.setAAD(Buffer.from(asBytes(aad)));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(payload), decipher.final()]);
    if (value.flags === "g") {
        return new Uint8Array(gunzipSync(plain));
    }
    return new Uint8Array(plain);
}

export function decryptContentText(key: Uint8Array, sealed: string, aad: Uint8Array | string): string {
    return decoder.decode(decryptContent(key, sealed, aad));
}

function envelopeKey(sharedSecret: Uint8Array, epkRaw: Uint8Array): Uint8Array {
    return hkdfSha256(sharedSecret, ENVELOPE_HKDF_INFO, epkRaw, KEY_BYTES);
}

export interface WrapKeyOptions {
    ephemeralPrivateKey?: KeyObject;
    iv?: Uint8Array;
}

export function wrapKey(
    recipientPublicKey: KeyObject,
    contentKey: Uint8Array,
    aad: Uint8Array | string,
    options: WrapKeyOptions = {},
): string {
    assertLength(contentKey, KEY_BYTES, "content key");
    const ephemeralPrivateKey =
        options.ephemeralPrivateKey ?? generateKeyPairSync("x25519").privateKey;
    const ephemeralPublicKey = createPublicKey(ephemeralPrivateKey);
    const epkRaw = rawSpkiPublicKey(ephemeralPublicKey, X25519_SPKI_PREFIX, "X25519");
    const shared = new Uint8Array(
        diffieHellman({ privateKey: ephemeralPrivateKey, publicKey: recipientPublicKey }),
    );
    const key = envelopeKey(shared, epkRaw);
    const iv = options.iv ? new Uint8Array(options.iv) : new Uint8Array(randomBytes(IV_BYTES));
    assertLength(iv, IV_BYTES, "envelope iv");
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
    cipher.setAAD(Buffer.from(asBytes(aad)));
    const encrypted = Buffer.concat([
        cipher.update(Buffer.from(contentKey)),
        cipher.final(),
        cipher.getAuthTag(),
    ]);
    const envelope: KeyEnvelope = {
        v: 1,
        alg: ENVELOPE_ALG,
        epk: toBase64Url(epkRaw),
        iv: toBase64Url(iv),
        ct: toBase64Url(encrypted),
    };
    return JSON.stringify(envelope);
}

export function parseKeyEnvelope(envelope: string): KeyEnvelope {
    let parsed: unknown;
    try {
        parsed = JSON.parse(envelope);
    } catch {
        throw new Error("invalid key envelope JSON");
    }
    if (!parsed || typeof parsed !== "object") {
        throw new Error("invalid key envelope");
    }
    const value = parsed as Partial<KeyEnvelope>;
    if (
        value.v !== 1 ||
        value.alg !== ENVELOPE_ALG ||
        typeof value.epk !== "string" ||
        typeof value.iv !== "string" ||
        typeof value.ct !== "string"
    ) {
        throw new Error("invalid key envelope fields");
    }
    return value as KeyEnvelope;
}

export function unwrapKey(
    recipientPrivateKey: KeyObject,
    envelope: string,
    aad: Uint8Array | string,
): Uint8Array {
    const value = parseKeyEnvelope(envelope);
    const epkRaw = fromBase64Url(value.epk);
    assertLength(epkRaw, KEY_BYTES, "ephemeral public key");
    const iv = fromBase64Url(value.iv);
    assertLength(iv, IV_BYTES, "envelope iv");
    const ct = Buffer.from(fromBase64Url(value.ct));
    if (ct.byteLength < 16) {
        throw new Error("key envelope is too short");
    }
    const ephemeralPublicKey = x25519PublicKeyFromRaw(epkRaw);
    const shared = new Uint8Array(
        diffieHellman({ privateKey: recipientPrivateKey, publicKey: ephemeralPublicKey }),
    );
    const key = envelopeKey(shared, epkRaw);
    const payload = ct.subarray(0, ct.byteLength - 16);
    const tag = ct.subarray(ct.byteLength - 16);
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
    decipher.setAAD(Buffer.from(asBytes(aad)));
    decipher.setAuthTag(tag);
    const plain = new Uint8Array(Buffer.concat([decipher.update(payload), decipher.final()]));
    assertLength(plain, KEY_BYTES, "wrapped content key");
    return plain;
}

export function signBytes(privateKey: KeyObject, data: Uint8Array | string): string {
    return toBase64Url(sign(null, Buffer.from(asBytes(data)), privateKey));
}

export function verifyBytes(
    publicKey: KeyObject,
    data: Uint8Array | string,
    signature: string,
): boolean {
    try {
        return verify(
            null,
            Buffer.from(asBytes(data)),
            publicKey,
            Buffer.from(fromBase64Url(signature)),
        );
    } catch {
        return false;
    }
}

export function signCanonical(privateKey: KeyObject, value: unknown): string {
    return signBytes(privateKey, canonicalBytes(value));
}

export function verifyCanonical(
    publicKey: KeyObject,
    value: unknown,
    signature: string,
): boolean {
    return verifyBytes(publicKey, canonicalBytes(value), signature);
}

export function normalizeRecoveryPassword(password: string): string {
    if (typeof password !== "string") {
        throw new Error("recovery password must be a string");
    }
    return password.normalize("NFC");
}

export function validateRecoveryPassword(password: string): string {
    const normalized = normalizeRecoveryPassword(password);
    if ([...normalized].length < 10) {
        throw new Error("recovery password must be at least 10 characters");
    }
    return normalized;
}

export function validateArgon2Params(params: Argon2Params): Argon2Params {
    const { m, t, p } = params;
    if (
        !Number.isInteger(m) ||
        !Number.isInteger(t) ||
        !Number.isInteger(p) ||
        m < ARGON2_PARAM_LIMITS.mMin ||
        m > ARGON2_PARAM_LIMITS.mMax ||
        t < ARGON2_PARAM_LIMITS.tMin ||
        t > ARGON2_PARAM_LIMITS.tMax ||
        p < ARGON2_PARAM_LIMITS.pMin ||
        p > ARGON2_PARAM_LIMITS.pMax
    ) {
        throw new Error("invalid Argon2id parameters");
    }
    if (m < 8 * p) {
        throw new Error("Argon2id memory cost is too small for parallelism");
    }
    return { m, t, p };
}

export async function deriveKek(
    password: string,
    salt: Uint8Array,
    params: Argon2Params = { ...DEFAULT_ARGON2_PARAMS },
): Promise<Uint8Array> {
    assertLength(salt, SALT_BYTES, "recovery salt");
    const checked = validateArgon2Params(params);
    const normalized = normalizeRecoveryPassword(password);
    const derived = await argon2idAsync(encoder.encode(normalized), salt, {
        m: checked.m,
        t: checked.t,
        p: checked.p,
        dkLen: KEY_BYTES,
    });
    return new Uint8Array(derived);
}

function recoveryAadBytes(
    userId: string,
    recoveryKeyId: string,
    params: Argon2Params,
    saltB64: string,
    encPub: string,
    signPub: string,
): Uint8Array {
    return canonicalBytes({
        domain: RECOVERY_AAD_DOMAIN,
        v: 1,
        user_id: userId,
        recovery_key_id: recoveryKeyId,
        kdf: {
            name: "argon2id",
            params: { m: params.m, t: params.t, p: params.p },
            salt: saltB64,
        },
        enc_pub: encPub,
        sign_pub: signPub,
    });
}

export interface CreateRecoveryOptions {
    recoverySeed?: Uint8Array;
    recoveryKeyId?: string;
    salt?: Uint8Array;
    params?: Argon2Params;
    iv?: Uint8Array;
}

export interface RecoveryRecordResult {
    record: RecoveryRecord;
    recoverySeed: Uint8Array;
    recoveryKeys: DerivedKeys;
}

export async function createRecoveryRecord(
    userId: string,
    password: string,
    options: CreateRecoveryOptions = {},
): Promise<RecoveryRecordResult> {
    const normalized = validateRecoveryPassword(password);
    const recoverySeed = options.recoverySeed
        ? new Uint8Array(options.recoverySeed)
        : generateSeed();
    assertLength(recoverySeed, SEED_BYTES, "recovery seed");
    const salt = options.salt ? new Uint8Array(options.salt) : new Uint8Array(randomBytes(SALT_BYTES));
    assertLength(salt, SALT_BYTES, "recovery salt");
    const params = validateArgon2Params(options.params ?? { ...DEFAULT_ARGON2_PARAMS });
    const recoveryKeyId = options.recoveryKeyId ?? randomUUID();
    const recoveryKeys = deriveRecoveryKeys(recoverySeed);
    const saltB64 = toBase64Url(salt);
    const aad = recoveryAadBytes(
        userId,
        recoveryKeyId,
        params,
        saltB64,
        recoveryKeys.enc.publicKeyB64,
        recoveryKeys.sign.publicKeyB64,
    );
    const kek = await deriveKek(normalized, salt, params);
    const iv = options.iv ? new Uint8Array(options.iv) : new Uint8Array(randomBytes(IV_BYTES));
    assertLength(iv, IV_BYTES, "recovery wrap iv");
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(kek), Buffer.from(iv));
    cipher.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([
        cipher.update(Buffer.from(recoverySeed)),
        cipher.final(),
        cipher.getAuthTag(),
    ]);
    const record: RecoveryRecord = {
        v: 1,
        recovery_key_id: recoveryKeyId,
        kdf: {
            name: "argon2id",
            params: { ...params },
            salt: saltB64,
        },
        wrap: {
            alg: "AES-256-GCM",
            iv: toBase64Url(iv),
            ct: toBase64Url(ct),
        },
        enc_pub: recoveryKeys.enc.publicKeyB64,
        sign_pub: recoveryKeys.sign.publicKeyB64,
    };
    return { record, recoverySeed, recoveryKeys };
}

export async function openRecoveryRecord(
    userId: string,
    password: string,
    record: RecoveryRecord | string,
): Promise<RecoveryRecordResult> {
    const parsed: RecoveryRecord = typeof record === "string" ? parseRecoveryRecord(record) : record;
    const params = validateArgon2Params(parsed.kdf.params);
    const salt = fromBase64Url(parsed.kdf.salt);
    assertLength(salt, SALT_BYTES, "recovery salt");
    const encPub = fromBase64Url(parsed.enc_pub);
    const signPub = fromBase64Url(parsed.sign_pub);
    assertLength(encPub, KEY_BYTES, "recovery enc public key");
    assertLength(signPub, KEY_BYTES, "recovery sign public key");
    const iv = fromBase64Url(parsed.wrap.iv);
    assertLength(iv, IV_BYTES, "recovery wrap iv");
    const ct = Buffer.from(fromBase64Url(parsed.wrap.ct));
    if (ct.byteLength < 16) {
        throw new Error("recovery wrap is too short");
    }
    const aad = recoveryAadBytes(
        userId,
        parsed.recovery_key_id,
        params,
        parsed.kdf.salt,
        parsed.enc_pub,
        parsed.sign_pub,
    );
    const kek = await deriveKek(password, salt, params);
    const payload = ct.subarray(0, ct.byteLength - 16);
    const tag = ct.subarray(ct.byteLength - 16);
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(kek), Buffer.from(iv));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(tag);
    const seed = new Uint8Array(Buffer.concat([decipher.update(payload), decipher.final()]));
    assertLength(seed, SEED_BYTES, "recovery seed");
    const recoveryKeys = deriveRecoveryKeys(seed);
    if (
        !bytesEqual(recoveryKeys.enc.publicRaw, encPub) ||
        !bytesEqual(recoveryKeys.sign.publicRaw, signPub)
    ) {
        throw new Error("recovery public key mismatch");
    }
    return { record: parsed, recoverySeed: seed, recoveryKeys };
}

export function parseRecoveryRecord(record: string): RecoveryRecord {
    let parsed: unknown;
    try {
        parsed = JSON.parse(record);
    } catch {
        throw new Error("invalid recovery record JSON");
    }
    if (!parsed || typeof parsed !== "object") {
        throw new Error("invalid recovery record");
    }
    const value = parsed as Partial<RecoveryRecord>;
    if (
        value.v !== 1 ||
        typeof value.recovery_key_id !== "string" ||
        !value.kdf ||
        value.kdf.name !== "argon2id" ||
        !value.kdf.params ||
        typeof value.kdf.params.m !== "number" ||
        typeof value.kdf.params.t !== "number" ||
        typeof value.kdf.params.p !== "number" ||
        typeof value.kdf.salt !== "string" ||
        !value.wrap ||
        value.wrap.alg !== "AES-256-GCM" ||
        typeof value.wrap.iv !== "string" ||
        typeof value.wrap.ct !== "string" ||
        typeof value.enc_pub !== "string" ||
        typeof value.sign_pub !== "string"
    ) {
        throw new Error("invalid recovery record fields");
    }
    validateArgon2Params(value.kdf.params);
    return value as RecoveryRecord;
}
