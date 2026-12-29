import { randomBytes, randomUUID } from "node:crypto";
import { cloudGet, cloudPost, cloudPut } from "./cloud";
import { readState } from "./device";
import {
    computeLinkSas,
    decryptContentText,
    deriveDeviceKeys,
    envelopeAadBytes,
    generateContentKey,
    generateSeed,
    linkRequestSigningInput,
    loadEd25519PublicKey,
    loadX25519PublicKey,
    openRecoveryRecord,
    rowAadBytes,
    signCanonical,
    toBase64Url,
    unwrapKey,
    verifyCanonical,
    wrapKey,
    type DerivedKeys,
    type RecoveryRecord,
} from "./e2ee";
import { ensureDeviceSeed, getSessionKey, setSessionKey } from "./e2eeStore";
import {
    downloadSession,
    invalidateSharedCache,
    listShares,
    shareSession,
    uploadSession,
    type ShareInfo,
    type SharedSession,
} from "./rawsync";

// E2EE 로스터·링크 승인·Private 공유 준비 흐름.

export interface RosterDevice {
    device_id: string;
    enc_pub: string;
    sign_pub: string;
    status: string;
    approved_at?: number;
}

export interface RosterDocument {
    v: number;
    user_id: string;
    roster_version: number;
    prev_hash: string | null;
    devices: RosterDevice[];
    recovery: {
        recovery_key_id: string;
        enc_pub: string;
        sign_pub: string;
    };
    issued_at: number;
    issued_by: {
        type: string;
        id: string;
    };
    signature?: string;
}

export interface RosterRow {
    rosterVersion: number;
    prevHash: string | null;
    document: string;
    documentHash: string;
    signerType: string;
    signerId: string;
    createdAt: number;
}

export interface LinkRequestRow {
    requestId: string;
    newDeviceId: string;
    encPub: string;
    signPub: string;
    ephemeralPub: string;
    nonce: string;
    baseRosterVersion: number;
    signedRequest: string;
    status: string;
    expiresAt: number;
    createdAt: number;
    resolvedAt: number | null;
    resolvedByDeviceId: string | null;
}

export interface E2eeDeviceRow {
    deviceId: string;
    label: string | null;
    status: string;
    lastSeenAt: number | null;
}

interface RecoveryRow {
    recoveryKeyId: string;
    encPub: string;
    signPub: string;
    kdfParams: string;
    salt: string;
    wrapNonce: string;
    wrapCiphertext: string;
    status: string;
    createdAt: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function parseRosterDocument(document: string): RosterDocument {
    let parsed: unknown;
    try {
        parsed = JSON.parse(document);
    } catch {
        throw new Error("invalid roster document JSON");
    }
    const row = asRecord(parsed);
    if (!row) {
        throw new Error("invalid roster document");
    }
    const recovery = asRecord(row.recovery);
    const issuedBy = asRecord(row.issued_by);
    if (
        typeof row.v !== "number" ||
        typeof row.user_id !== "string" ||
        typeof row.roster_version !== "number" ||
        !Array.isArray(row.devices) ||
        !recovery ||
        typeof recovery.recovery_key_id !== "string" ||
        typeof recovery.enc_pub !== "string" ||
        typeof recovery.sign_pub !== "string" ||
        typeof row.issued_at !== "number" ||
        !issuedBy ||
        typeof issuedBy.type !== "string" ||
        typeof issuedBy.id !== "string"
    ) {
        throw new Error("invalid roster document fields");
    }
    const devices = row.devices.map((item): RosterDevice => {
        const device = asRecord(item);
        if (
            !device ||
            typeof device.device_id !== "string" ||
            typeof device.enc_pub !== "string" ||
            typeof device.sign_pub !== "string" ||
            typeof device.status !== "string"
        ) {
            throw new Error("invalid roster device entry");
        }
        return {
            device_id: device.device_id,
            enc_pub: device.enc_pub,
            sign_pub: device.sign_pub,
            status: device.status,
            approved_at: typeof device.approved_at === "number" ? device.approved_at : undefined,
        };
    });
    const doc: RosterDocument = {
        v: row.v,
        user_id: row.user_id,
        roster_version: row.roster_version,
        prev_hash: typeof row.prev_hash === "string" ? row.prev_hash : null,
        devices,
        recovery: {
            recovery_key_id: recovery.recovery_key_id,
            enc_pub: recovery.enc_pub,
            sign_pub: recovery.sign_pub,
        },
        issued_at: row.issued_at,
        issued_by: { type: issuedBy.type, id: issuedBy.id },
        signature: typeof row.signature === "string" ? row.signature : undefined,
    };
    verifyRosterSignature(doc);
    return doc;
}

function unsignedRoster(doc: RosterDocument): Omit<RosterDocument, "signature"> {
    const { signature: _signature, ...rest } = doc;
    return rest;
}

function verifyRosterSignature(doc: RosterDocument): void {
    if (!doc.signature) {
        throw new Error("roster signature is missing");
    }
    let signPub: string | undefined;
    if (doc.issued_by.type === "device") {
        signPub = doc.devices.find((device) => device.device_id === doc.issued_by.id)?.sign_pub;
    } else if (doc.issued_by.type === "recovery") {
        signPub = doc.recovery.sign_pub;
    }
    if (!signPub) {
        throw new Error("roster signer public key not found");
    }
    if (!verifyCanonical(loadEd25519PublicKey(signPub), unsignedRoster(doc), doc.signature)) {
        throw new Error("roster signature verification failed");
    }
}

function signRoster(doc: Omit<RosterDocument, "signature">, signPrivateKey: DerivedKeys["sign"]["privateKey"]): RosterDocument {
    return { ...doc, signature: signCanonical(signPrivateKey, doc) };
}

function parseRecoveryRow(row: RecoveryRow): RecoveryRecord {
    let params: unknown;
    try {
        params = JSON.parse(row.kdfParams);
    } catch {
        throw new Error("invalid recovery kdf params");
    }
    const parsed = asRecord(params);
    if (
        !parsed ||
        typeof parsed.m !== "number" ||
        typeof parsed.t !== "number" ||
        typeof parsed.p !== "number"
    ) {
        throw new Error("invalid recovery kdf params");
    }
    return {
        v: 1,
        recovery_key_id: row.recoveryKeyId,
        kdf: {
            name: "argon2id",
            params: { m: parsed.m, t: parsed.t, p: parsed.p },
            salt: row.salt,
        },
        wrap: {
            alg: "AES-256-GCM",
            iv: row.wrapNonce,
            ct: row.wrapCiphertext,
        },
        enc_pub: row.encPub,
        sign_pub: row.signPub,
    };
}

export async function getRecoveryRecord(): Promise<RecoveryRecord | null> {
    const body = (await cloudGet("/api/daemon/e2ee/recovery")) as {
        data?: { recovery?: RecoveryRow | null };
    };
    const row = body.data?.recovery;
    return row ? parseRecoveryRow(row) : null;
}

export async function saveRecoveryRecord(record: RecoveryRecord): Promise<void> {
    await cloudPut("/api/daemon/e2ee/recovery", record);
}

export async function getRosterRow(): Promise<RosterRow | null> {
    const body = (await cloudGet("/api/daemon/e2ee/roster")) as { data?: { roster?: RosterRow | null } };
    return body.data?.roster ?? null;
}

export async function getRosterDocument(): Promise<{ row: RosterRow; document: RosterDocument } | null> {
    const row = await getRosterRow();
    if (!row) {
        return null;
    }
    return { row, document: parseRosterDocument(row.document) };
}

export async function getMyDeviceKeyStatus(): Promise<string | null> {
    const state = readState();
    if (!state?.deviceId) {
        return null;
    }
    const body = (await cloudGet("/api/daemon/e2ee/device-keys")) as {
        data?: { devices?: { deviceId: string; status: string }[] };
    };
    return body.data?.devices?.find((item) => item.deviceId === state.deviceId)?.status ?? null;
}

export async function listE2eeDevices(): Promise<E2eeDeviceRow[]> {
    const body = (await cloudGet("/api/daemon/e2ee/devices")) as {
        data?: { devices?: E2eeDeviceRow[] };
    };
    return body.data?.devices ?? [];
}

export async function listOnlineOtherE2eeDevices(): Promise<E2eeDeviceRow[]> {
    const state = readState();
    const now = Date.now();
    const devices = await listE2eeDevices();
    return devices.filter(
        (device) =>
            device.deviceId !== state?.deviceId &&
            typeof device.lastSeenAt === "number" &&
            now - device.lastSeenAt <= 120_000,
    );
}

export function privateShareRef(share: ShareInfo): SharedSession {
    return {
        sessionId: share.sessionId,
        title: null,
        parentId: null,
        linkedAt: share.sharedAt,
        updatedAt: share.updatedAt,
        deletedAt: null,
        downCursor: null,
        upCursor: null,
        encryptionMode: "private",
        shareId: share.shareId ?? null,
        shareEpoch: share.shareEpoch ?? 1,
        keyVersion: share.keyVersion ?? 1,
    };
}

export function privateSharesOf(shares: ShareInfo[]): ShareInfo[] {
    return shares.filter((share) => share.encryptionMode === "private" && typeof share.shareId === "string");
}

export async function getPrivateShareTitle(share: ShareInfo): Promise<string | null> {
    const state = readState();
    const shareId = share.shareId;
    if (!state?.userId || !shareId) {
        return null;
    }
    const shareEpoch = share.shareEpoch ?? 1;
    const keyVersion = share.keyVersion ?? 1;
    const stored = getSessionKey(share.sessionId);
    if (
        !stored ||
        stored.shareId !== shareId ||
        stored.shareEpoch !== shareEpoch ||
        stored.keyVersion !== keyVersion
    ) {
        return null;
    }
    try {
        const qs = new URLSearchParams({ sessionId: share.sessionId, limit: "1" });
        const body = (await cloudGet(`/api/daemon/session-messages?${qs.toString()}`)) as {
            data?: { state?: { payload?: string } | null };
        };
        const payload = body.data?.state?.payload;
        if (!payload) {
            return null;
        }
        const plain = JSON.parse(
            decryptContentText(
                stored.key,
                payload,
                rowAadBytes({
                    userId: state.userId,
                    sessionId: share.sessionId,
                    shareId,
                    shareEpoch,
                    keyVersion,
                    kind: "state",
                }),
            ),
        ) as { title?: unknown };
        return typeof plain.title === "string" ? plain.title : null;
    } catch {
        return null;
    }
}

function ensureLocalIdentity(): { userId: string; deviceId: string; seed: Uint8Array; keys: DerivedKeys } {
    const state = readState();
    if (!state?.userId || !state.deviceId) {
        throw new Error("not logged in. run `localagents login` first");
    }
    const seed = ensureDeviceSeed(state.deviceId);
    return {
        userId: state.userId,
        deviceId: state.deviceId,
        seed,
        keys: deriveDeviceKeys(seed),
    };
}

function activeDeviceInRoster(doc: RosterDocument, deviceId: string): RosterDevice | null {
    return doc.devices.find((device) => device.device_id === deviceId && device.status === "active") ?? null;
}

async function ensureGenesisRoster(
    userId: string,
    deviceId: string,
    keys: DerivedKeys,
    recovery: RecoveryRecord,
): Promise<RosterRow> {
    const existing = await getRosterRow();
    if (existing) {
        return existing;
    }
    const now = Date.now();
    const unsigned: Omit<RosterDocument, "signature"> = {
        v: 1,
        user_id: userId,
        roster_version: 1,
        prev_hash: null,
        devices: [
            {
                device_id: deviceId,
                enc_pub: keys.enc.publicKeyB64,
                sign_pub: keys.sign.publicKeyB64,
                status: "active",
                approved_at: now,
            },
        ],
        recovery: {
            recovery_key_id: recovery.recovery_key_id,
            enc_pub: recovery.enc_pub,
            sign_pub: recovery.sign_pub,
        },
        issued_at: now,
        issued_by: { type: "device", id: deviceId },
    };
    const signed = signRoster(unsigned, keys.sign.privateKey);
    const body = (await cloudPut("/api/daemon/e2ee/roster", {
        baseRosterVersion: 0,
        document: JSON.stringify(signed),
        signerType: "device",
        signerId: deviceId,
    })) as { data?: RosterRow };
    if (!body.data) {
        throw new Error("failed to create private roster");
    }
    return body.data;
}

export async function sharePrivateSession(
    sessionId: string,
    recoveryRecord: RecoveryRecord,
    onProgress?: (done: number, total: number) => void,
): Promise<{ shareId: string; shareEpoch: number; keyVersion: number }> {
    const { userId, deviceId, keys } = ensureLocalIdentity();
    const rosterRow = await ensureGenesisRoster(userId, deviceId, keys, recoveryRecord);
    const doc = parseRosterDocument(rosterRow.document);
    const self = activeDeviceInRoster(doc, deviceId);
    if (
        !self ||
        self.enc_pub !== keys.enc.publicKeyB64 ||
        self.sign_pub !== keys.sign.publicKeyB64
    ) {
        throw new Error("this PC is not an approved device for Private sessions. run `localagents link` first");
    }
    if (
        doc.recovery.recovery_key_id !== recoveryRecord.recovery_key_id ||
        doc.recovery.enc_pub !== recoveryRecord.enc_pub ||
        doc.recovery.sign_pub !== recoveryRecord.sign_pub
    ) {
        throw new Error("local recovery key does not match the signed roster");
    }

    const shareId = randomUUID();
    const shareEpoch = 1;
    const keyVersion = 1;
    const key = generateContentKey();
    const envelopes: { recipientType: "device" | "recovery"; recipientId: string; envelope: string }[] = [];

    for (const device of doc.devices) {
        if (device.status !== "active") {
            continue;
        }
        const aad = envelopeAadBytes({
            userId,
            sessionId,
            shareId,
            shareEpoch,
            keyVersion,
            recipientType: "device",
            recipientId: device.device_id,
            senderDeviceId: deviceId,
        });
        envelopes.push({
            recipientType: "device",
            recipientId: device.device_id,
            envelope: wrapKey(loadX25519PublicKey(device.enc_pub), key, aad),
        });
    }
    const recoveryAad = envelopeAadBytes({
        userId,
        sessionId,
        shareId,
        shareEpoch,
        keyVersion,
        recipientType: "recovery",
        recipientId: doc.recovery.recovery_key_id,
        senderDeviceId: deviceId,
    });
    envelopes.push({
        recipientType: "recovery",
        recipientId: doc.recovery.recovery_key_id,
        envelope: wrapKey(loadX25519PublicKey(doc.recovery.enc_pub), key, recoveryAad),
    });

    const shared = await shareSession(sessionId, { mode: "private", shareId });
    if (shared.shareId && shared.shareId !== shareId) {
        throw new Error("server issued an unexpected shareId");
    }
    await cloudPut("/api/daemon/e2ee/envelopes", {
        sessionId,
        shareId,
        shareEpoch,
        keyVersion,
        envelopes,
    });
    setSessionKey(sessionId, { shareId, shareEpoch, keyVersion, key });
    invalidateSharedCache();
    const sessionRef: SharedSession = {
        sessionId,
        title: null,
        parentId: null,
        linkedAt: new Date().toISOString(),
        updatedAt: null,
        deletedAt: null,
        downCursor: null,
        upCursor: null,
        encryptionMode: "private",
        shareId,
        shareEpoch,
        keyVersion,
    };
    await uploadSession(sessionId, true, onProgress, undefined, sessionRef);
    return { shareId, shareEpoch, keyVersion };
}

export async function createLinkRequest(): Promise<LinkRequestRow> {
    const { userId, deviceId, keys } = ensureLocalIdentity();
    const roster = await getRosterDocument();
    if (!roster) {
        throw new Error("no private roster exists yet");
    }
    const requestId = randomUUID();
    const ephemeralSeed = generateSeed();
    const ephemeralPub = deriveDeviceKeys(ephemeralSeed).enc.publicKeyB64;
    const nonce = toBase64Url(new Uint8Array(randomBytes(16)));
    const signingInput = linkRequestSigningInput({
        requestId,
        userId,
        deviceId,
        encPub: keys.enc.publicKeyB64,
        signPub: keys.sign.publicKeyB64,
        ephemeralPub,
        nonce,
        baseRosterVersion: roster.row.rosterVersion,
    });
    const signedRequest = signCanonical(keys.sign.privateKey, signingInput);
    const body = (await cloudPost("/api/daemon/e2ee/link-requests", {
        requestId,
        encPub: keys.enc.publicKeyB64,
        signPub: keys.sign.publicKeyB64,
        ephemeralPub,
        nonce,
        baseRosterVersion: roster.row.rosterVersion,
        signedRequest,
        ttlSec: 300,
    })) as { data?: LinkRequestRow };
    if (!body.data) {
        throw new Error("failed to create link request");
    }
    return body.data;
}

export async function getLinkRequest(requestId: string): Promise<LinkRequestRow | null> {
    const body = (await cloudGet("/api/daemon/e2ee/link-requests?status=all")) as {
        data?: { requests?: LinkRequestRow[] };
    };
    return body.data?.requests?.find((request) => request.requestId === requestId) ?? null;
}

export async function cancelLinkRequest(requestId: string): Promise<void> {
    await cloudPost(`/api/daemon/e2ee/link-requests/${encodeURIComponent(requestId)}/cancel`, {});
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForLinkRequest(
    request: LinkRequestRow,
    onTick?: (remainingMs: number) => void,
): Promise<LinkRequestRow> {
    for (;;) {
        const current = await getLinkRequest(request.requestId);
        if (current && current.status !== "pending") {
            return current;
        }
        const remaining = request.expiresAt - Date.now();
        if (remaining <= 0) {
            return current ?? { ...request, status: "expired" };
        }
        onTick?.(remaining);
        await sleep(1000);
    }
}

async function receiveDeviceEnvelopes(
    shares: ShareInfo[],
    fallbackSenderDeviceId?: string,
): Promise<number> {
    const { userId, deviceId, keys } = ensureLocalIdentity();
    let count = 0;
    for (const share of shares) {
        const sessionId = share.sessionId;
        const shareId = share.shareId ?? "";
        const shareEpoch = share.shareEpoch ?? 1;
        const keyVersion = share.keyVersion ?? 1;
        const qs = new URLSearchParams({
            sessionId,
            shareId,
            shareEpoch: String(shareEpoch),
            keyVersion: String(keyVersion),
            recipientType: "device",
        });
        const body = (await cloudGet(`/api/daemon/e2ee/envelopes?${qs.toString()}`)) as {
            data?: { envelope?: string | null; senderDeviceId?: string | null };
        };
        const envelope = body.data?.envelope;
        const senderDeviceId = body.data?.senderDeviceId ?? fallbackSenderDeviceId;
        if (!envelope) {
            throw new Error(`missing key envelope for ${sessionId.slice(0, 12)}`);
        }
        if (!senderDeviceId) {
            throw new Error(`key envelope sender is missing for ${sessionId.slice(0, 12)}`);
        }
        const aad = envelopeAadBytes({
            userId,
            sessionId,
            shareId,
            shareEpoch,
            keyVersion,
            recipientType: "device",
            recipientId: deviceId,
            senderDeviceId,
        });
        const key = unwrapKey(keys.enc.privateKey, envelope, aad);
        setSessionKey(sessionId, { shareId, shareEpoch, keyVersion, key });
        count += 1;
    }
    invalidateSharedCache();
    return count;
}

export async function receiveApprovedLinkKeys(
    request: LinkRequestRow,
    selectedShares?: ShareInfo[],
): Promise<number> {
    if (!request.resolvedByDeviceId) {
        throw new Error("approval device id is missing");
    }
    const shares = selectedShares ?? privateSharesOf(await listShares());
    return receiveDeviceEnvelopes(shares, request.resolvedByDeviceId);
}

function hasValidSessionKey(share: ShareInfo): boolean {
    const shareId = share.shareId;
    if (!shareId) {
        return false;
    }
    const stored = getSessionKey(share.sessionId);
    return Boolean(
        stored &&
            stored.shareId === shareId &&
            stored.shareEpoch === (share.shareEpoch ?? 1) &&
            stored.keyVersion === (share.keyVersion ?? 1),
    );
}

// 이미 승인된 기기가 나중에 새 Private 세션을 link할 때 자기 기기 봉투를 받아 복호화한다.
export async function receiveMissingPrivateKeys(shares: ShareInfo[]): Promise<number> {
    const missing = shares.filter((share) => !hasValidSessionKey(share));
    if (missing.length === 0) {
        return 0;
    }
    return receiveDeviceEnvelopes(missing);
}

export async function listPendingLinkRequests(): Promise<LinkRequestRow[]> {
    const body = (await cloudGet("/api/daemon/e2ee/link-requests?status=pending")) as {
        data?: { requests?: LinkRequestRow[] };
    };
    return body.data?.requests ?? [];
}

function buildSasInput(request: LinkRequestRow) {
    const state = readState();
    return {
        requestId: request.requestId,
        userId: state?.userId ?? "",
        deviceId: request.newDeviceId,
        encPub: request.encPub,
        signPub: request.signPub,
        ephemeralPub: request.ephemeralPub,
        nonce: request.nonce,
        baseRosterVersion: request.baseRosterVersion,
        createdAt: request.createdAt,
        expiresAt: request.expiresAt,
    };
}

export function linkRequestSas(request: LinkRequestRow): string {
    return computeLinkSas(buildSasInput(request));
}

export async function approveLinkRequest(
    request: LinkRequestRow,
    approverDeviceIdInput?: string,
): Promise<{ rosterVersion: number; envelopedSessions: number }> {
    const { userId, deviceId: localDeviceId, keys } = ensureLocalIdentity();
    const approverDeviceId = approverDeviceIdInput ?? localDeviceId;
    const signingInput = linkRequestSigningInput({
        requestId: request.requestId,
        userId,
        deviceId: request.newDeviceId,
        encPub: request.encPub,
        signPub: request.signPub,
        ephemeralPub: request.ephemeralPub,
        nonce: request.nonce,
        baseRosterVersion: request.baseRosterVersion,
    });
    if (!verifyCanonical(loadEd25519PublicKey(request.signPub), signingInput, request.signedRequest)) {
        throw new Error("link request signature is invalid");
    }
    const roster = await getRosterDocument();
    if (!roster || roster.row.rosterVersion !== request.baseRosterVersion) {
        throw new Error("roster version changed; refresh pending requests");
    }
    const self = activeDeviceInRoster(roster.document, approverDeviceId);
    if (
        !self ||
        self.enc_pub !== keys.enc.publicKeyB64 ||
        self.sign_pub !== keys.sign.publicKeyB64
    ) {
        throw new Error("this PC's device key is not active in the roster");
    }
    const now = Date.now();
    const nextDevice: RosterDevice = {
        device_id: request.newDeviceId,
        enc_pub: request.encPub,
        sign_pub: request.signPub,
        status: "active",
        approved_at: now,
    };
    const unsigned: Omit<RosterDocument, "signature"> = {
        ...unsignedRoster(roster.document),
        roster_version: roster.row.rosterVersion + 1,
        prev_hash: roster.row.documentHash,
        devices: [
            ...roster.document.devices.filter((device) => device.device_id !== request.newDeviceId),
            nextDevice,
        ],
        issued_at: now,
        issued_by: { type: "device", id: approverDeviceId },
    };
    const signed = signRoster(unsigned, keys.sign.privateKey);

    const envelopes: {
        sessionId: string;
        shareId: string;
        shareEpoch: number;
        keyVersion: number;
        envelope: string;
    }[] = [];
    const privateShares = privateSharesOf(await listShares());
    for (const share of privateShares) {
        const shareId = share.shareId ?? "";
        const shareEpoch = share.shareEpoch ?? 1;
        const keyVersion = share.keyVersion ?? 1;
        const stored = getSessionKey(share.sessionId);
        if (
            !stored ||
            stored.shareId !== shareId ||
            stored.shareEpoch !== shareEpoch ||
            stored.keyVersion !== keyVersion
        ) {
            throw new Error(`missing local key for private session ${share.sessionId.slice(0, 12)}`);
        }
        const aad = envelopeAadBytes({
            userId,
            sessionId: share.sessionId,
            shareId,
            shareEpoch,
            keyVersion,
            recipientType: "device",
            recipientId: request.newDeviceId,
            senderDeviceId: approverDeviceId,
        });
        envelopes.push({
            sessionId: share.sessionId,
            shareId,
            shareEpoch,
            keyVersion,
            envelope: wrapKey(loadX25519PublicKey(request.encPub), stored.key, aad),
        });
    }

    const body = (await cloudPost(
        `/api/daemon/e2ee/link-requests/${encodeURIComponent(request.requestId)}/approve`,
        {
            baseRosterVersion: request.baseRosterVersion,
            document: JSON.stringify(signed),
            signerType: "device",
            signerId: approverDeviceId,
            envelopes,
        },
    )) as { data?: { rosterVersion?: number; envelopedSessions?: number } };
    return {
        rosterVersion: body.data?.rosterVersion ?? roster.row.rosterVersion + 1,
        envelopedSessions: body.data?.envelopedSessions ?? envelopes.length,
    };
}

export async function removeE2eeDevice(targetDeviceId: string): Promise<{ rosterVersion: number }> {
    const { userId, deviceId, keys } = ensureLocalIdentity();
    if (targetDeviceId === deviceId) {
        throw new Error("cannot remove this PC from itself");
    }
    const roster = await getRosterDocument();
    if (!roster) {
        throw new Error("no private roster exists");
    }
    const self = activeDeviceInRoster(roster.document, deviceId);
    if (
        !self ||
        self.enc_pub !== keys.enc.publicKeyB64 ||
        self.sign_pub !== keys.sign.publicKeyB64
    ) {
        throw new Error("this PC's device key is not active in the roster");
    }
    const target = activeDeviceInRoster(roster.document, targetDeviceId);
    if (!target) {
        throw new Error("device is not active");
    }
    const activeCount = roster.document.devices.filter((device) => device.status === "active").length;
    if (activeCount <= 1) {
        throw new Error("last active device cannot be removed; link or recover another device first");
    }
    const now = Date.now();
    const unsigned: Omit<RosterDocument, "signature"> = {
        ...unsignedRoster(roster.document),
        roster_version: roster.row.rosterVersion + 1,
        prev_hash: roster.row.documentHash,
        devices: roster.document.devices.map((device) =>
            device.device_id === targetDeviceId ? { ...device, status: "revoked" } : device,
        ),
        issued_at: now,
        issued_by: { type: "device", id: deviceId },
    };
    const signed = signRoster(unsigned, keys.sign.privateKey);
    const body = (await cloudPost(
        `/api/daemon/e2ee/devices/${encodeURIComponent(targetDeviceId)}/remove`,
        {
            baseRosterVersion: roster.row.rosterVersion,
            document: JSON.stringify(signed),
            signerType: "device",
            signerId: deviceId,
        },
    )) as { data?: { rosterVersion?: number } };
    return { rosterVersion: body.data?.rosterVersion ?? roster.row.rosterVersion + 1 };
}

export async function recoverPrivateAccess(password: string): Promise<{ keyCount: number; rosterVersion: number }> {
    const { userId, deviceId, keys } = ensureLocalIdentity();
    const recovery = await getRecoveryRecord();
    if (!recovery) {
        throw new Error("no recovery key is configured for this account");
    }
    const opened = await openRecoveryRecord(userId, password, recovery);
    const roster = await getRosterDocument();
    if (!roster) {
        throw new Error("no Private sessions exist on the server");
    }
    const privateShares = privateSharesOf(await listShares());
    if (privateShares.length === 0) {
        throw new Error("no Private sessions exist on the server");
    }

    const sessionKeys = new Map<string, { share: ShareInfo; key: Uint8Array }>();
    for (const share of privateShares) {
        const shareId = share.shareId ?? "";
        const shareEpoch = share.shareEpoch ?? 1;
        const keyVersion = share.keyVersion ?? 1;
        const qs = new URLSearchParams({
            sessionId: share.sessionId,
            shareId,
            shareEpoch: String(shareEpoch),
            keyVersion: String(keyVersion),
            recipientType: "recovery",
        });
        const body = (await cloudGet(`/api/daemon/e2ee/envelopes?${qs.toString()}`)) as {
            data?: {
                envelopes?: { recipientId: string; envelope: string; senderDeviceId?: string | null }[];
            };
        };
        const envelopeRow = body.data?.envelopes?.find(
            (row) => row.recipientId === recovery.recovery_key_id,
        );
        if (!envelopeRow) {
            throw new Error(`missing recovery envelope for ${share.sessionId.slice(0, 12)}`);
        }
        if (!envelopeRow.senderDeviceId) {
            throw new Error(`recovery envelope sender is missing for ${share.sessionId.slice(0, 12)}`);
        }
        const aad = envelopeAadBytes({
            userId,
            sessionId: share.sessionId,
            shareId,
            shareEpoch,
            keyVersion,
            recipientType: "recovery",
            recipientId: recovery.recovery_key_id,
            senderDeviceId: envelopeRow.senderDeviceId,
        });
        const key = unwrapKey(opened.recoveryKeys.enc.privateKey, envelopeRow.envelope, aad);
        sessionKeys.set(share.sessionId, { share, key });
    }

    const now = Date.now();
    const unsigned: Omit<RosterDocument, "signature"> = {
        ...unsignedRoster(roster.document),
        roster_version: roster.row.rosterVersion + 1,
        prev_hash: roster.row.documentHash,
        devices: [
            ...roster.document.devices.filter((device) => device.device_id !== deviceId),
            {
                device_id: deviceId,
                enc_pub: keys.enc.publicKeyB64,
                sign_pub: keys.sign.publicKeyB64,
                status: "active",
                approved_at: now,
            },
        ],
        issued_at: now,
        issued_by: { type: "recovery", id: recovery.recovery_key_id },
    };
    const signed = signRoster(unsigned, opened.recoveryKeys.sign.privateKey);
    const rosterBody = (await cloudPut("/api/daemon/e2ee/roster", {
        baseRosterVersion: roster.row.rosterVersion,
        document: JSON.stringify(signed),
        signerType: "recovery",
        signerId: recovery.recovery_key_id,
    })) as { data?: { rosterVersion?: number } };
    const rosterVersion = rosterBody.data?.rosterVersion ?? roster.row.rosterVersion + 1;

    for (const [sessionId, entry] of sessionKeys) {
        const shareId = entry.share.shareId ?? "";
        const shareEpoch = entry.share.shareEpoch ?? 1;
        const keyVersion = entry.share.keyVersion ?? 1;
        const aad = envelopeAadBytes({
            userId,
            sessionId,
            shareId,
            shareEpoch,
            keyVersion,
            recipientType: "device",
            recipientId: deviceId,
            senderDeviceId: deviceId,
        });
        await cloudPut("/api/daemon/e2ee/envelopes", {
            sessionId,
            shareId,
            shareEpoch,
            keyVersion,
            envelopes: [
                {
                    recipientType: "device",
                    recipientId: deviceId,
                    envelope: wrapKey(keys.enc.publicKey, entry.key, aad),
                },
            ],
        });
        setSessionKey(sessionId, { shareId, shareEpoch, keyVersion, key: entry.key });
    }
    invalidateSharedCache();
    return { keyCount: sessionKeys.size, rosterVersion };
}

export async function rotateAllPrivateSessions(): Promise<number> {
    const { userId, deviceId, keys } = ensureLocalIdentity();
    const roster = await getRosterDocument();
    if (!roster) {
        throw new Error("no private roster exists");
    }
    const self = activeDeviceInRoster(roster.document, deviceId);
    if (
        !self ||
        self.enc_pub !== keys.enc.publicKeyB64 ||
        self.sign_pub !== keys.sign.publicKeyB64
    ) {
        throw new Error("this PC's device key is not active in the roster");
    }
    const recovery = await getRecoveryRecord();
    if (!recovery) {
        throw new Error("recovery key is missing; cannot rotate sessions");
    }
    const shares = privateSharesOf(await listShares());
    let rotated = 0;
    for (const share of shares) {
        const sessionId = share.sessionId;
        const shareId = share.shareId ?? "";
        const oldEpoch = share.shareEpoch ?? 1;
        const oldKeyVersion = share.keyVersion ?? 1;
        const stored = getSessionKey(sessionId);
        if (
            !stored ||
            stored.shareId !== shareId ||
            stored.shareEpoch !== oldEpoch ||
            stored.keyVersion !== oldKeyVersion
        ) {
            throw new Error(`missing local key for private session ${sessionId.slice(0, 12)}`);
        }
        // 회전 전에 현재 서버 스냅샷을 내려받아 로컬 변경과 합친다.
        await downloadSession(sessionId, null, 1_000, undefined, undefined, privateShareRef(share));
        const newEpoch = oldEpoch + 1;
        const newKeyVersion = oldKeyVersion + 1;
        const prepared = (await cloudPost(
            `/api/daemon/e2ee/sessions/${encodeURIComponent(sessionId)}/rotate/prepare`,
            { shareId, baseEpoch: oldEpoch },
        )) as { data?: { shareEpoch?: number; keyVersion?: number } };
        const epoch = prepared.data?.shareEpoch ?? newEpoch;
        const keyVersion = prepared.data?.keyVersion ?? newKeyVersion;
        const newKey = generateContentKey();
        await cloudPost(
            `/api/daemon/e2ee/sessions/${encodeURIComponent(sessionId)}/rotate/activate`,
            { shareId, shareEpoch: epoch, keyVersion },
        );
        const envelopes: { recipientType: "device" | "recovery"; recipientId: string; envelope: string }[] = [];
        for (const device of roster.document.devices) {
            if (device.status !== "active") {
                continue;
            }
            const aad = envelopeAadBytes({
                userId,
                sessionId,
                shareId,
                shareEpoch: epoch,
                keyVersion,
                recipientType: "device",
                recipientId: device.device_id,
                senderDeviceId: deviceId,
            });
            envelopes.push({
                recipientType: "device",
                recipientId: device.device_id,
                envelope: wrapKey(loadX25519PublicKey(device.enc_pub), newKey, aad),
            });
        }
        const recoveryAad = envelopeAadBytes({
            userId,
            sessionId,
            shareId,
            shareEpoch: epoch,
            keyVersion,
            recipientType: "recovery",
            recipientId: recovery.recovery_key_id,
            senderDeviceId: deviceId,
        });
        envelopes.push({
            recipientType: "recovery",
            recipientId: recovery.recovery_key_id,
            envelope: wrapKey(loadX25519PublicKey(recovery.enc_pub), newKey, recoveryAad),
        });
        await cloudPut("/api/daemon/e2ee/envelopes", {
            sessionId,
            shareId,
            shareEpoch: epoch,
            keyVersion,
            envelopes,
        });
        setSessionKey(sessionId, { shareId, shareEpoch: epoch, keyVersion, key: newKey });
        await uploadSession(sessionId, true, undefined, undefined, {
            ...privateShareRef(share),
            shareEpoch: epoch,
            keyVersion,
        });
        rotated += 1;
    }
    invalidateSharedCache();
    return rotated;
}

export { parseRosterDocument };
