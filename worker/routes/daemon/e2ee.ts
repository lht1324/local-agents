import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { d1All, d1First, d1Run, getD1 } from "../../../lib/d1/client";
import { isE2eeEnabled, type AppEnv } from "../../../lib/env";
import type { DeviceVariables } from "../../middleware/device";
import { notifyInBackground } from "../../notify";
import { getBaseResponse } from "../../utils/getBaseResponse";

// E2EE 기기/로스터/링크 승인/복구/봉투/회전 API.
// 기능 플래그가 꺼져 있으면 모든 경로가 404를 반환한다.

const e2ee = new Hono<{ Bindings: AppEnv; Variables: DeviceVariables }>();

e2ee.use("*", async (_c, next) => {
    if (!isE2eeEnabled()) {
        return getBaseResponse({ success: false, status: 404, error: "e2ee is not enabled" });
    }
    await next();
});

function str(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function int(value: unknown): number | null {
    return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function isBase64UrlKey(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function sessionStub(env: AppEnv, sessionId: string): DurableObjectStub {
    return env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(`session:${sessionId}`));
}

function isPlainString(value: unknown, max = 4096): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= max;
}

async function sha256Hex(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

interface RosterRow {
    rosterVersion: number;
    prevHash: string | null;
    document: string;
    documentHash: string;
    signerType: string;
    signerId: string;
    createdAt: number;
}

async function latestRoster(userId: string): Promise<RosterRow | null> {
    return d1First<RosterRow>(
        `SELECT roster_version AS rosterVersion, prev_hash AS prevHash, document,
                document_hash AS documentHash, signer_type AS signerType,
                signer_id AS signerId, created_at AS createdAt
         FROM device_rosters
         WHERE user_id = ?
         ORDER BY roster_version DESC
         LIMIT 1`,
        userId,
    );
}

async function isActiveDevice(userId: string, deviceId: string): Promise<boolean> {
    const row = await d1First<{ n: number }>(
        `SELECT 1 AS n FROM device_crypto_keys
         WHERE user_id = ? AND device_id = ? AND status = 'active' AND revoked_at IS NULL
         LIMIT 1`,
        userId,
        deviceId,
    );
    return row !== null;
}

interface PreparedRoster {
    version: number;
    prevHash: string | null;
    document: string;
    documentHash: string;
    signerType: string;
    signerId: string;
}

async function prepareRoster(
    userId: string,
    deviceId: string,
    baseVersion: number | null,
    document: string | null,
    signerTypeInput: string | null,
    signerIdInput: string | null,
): Promise<{ ok: true; value: PreparedRoster } | { ok: false; status: number; error: string }> {
    if (baseVersion === null || baseVersion < 0 || !document || document.length > 256_000) {
        return { ok: false, status: 400, error: "baseRosterVersion and document are required" };
    }
    let parsed: Record<string, unknown> | null = null;
    try {
        parsed = asRecord(JSON.parse(document));
    } catch {
        parsed = null;
    }
    if (!parsed) {
        return { ok: false, status: 400, error: "invalid roster document" };
    }
    if (parsed.roster_version !== baseVersion + 1) {
        return { ok: false, status: 400, error: "roster_version must equal baseRosterVersion + 1" };
    }
    const latest = await latestRoster(userId);
    if (baseVersion === 0) {
        if (latest) {
            return { ok: false, status: 409, error: "roster already exists" };
        }
    } else {
        if (!latest || latest.rosterVersion !== baseVersion) {
            return { ok: false, status: 409, error: "roster version conflict" };
        }
        if (parsed.prev_hash !== latest.documentHash) {
            return { ok: false, status: 409, error: "prev_hash mismatch" };
        }
    }
    const issuedBy = asRecord(parsed.issued_by);
    const signerType = signerTypeInput ?? (issuedBy?.type === "recovery" ? "recovery" : "device");
    const signerId = signerIdInput ?? str(issuedBy?.id) ?? deviceId;
    if (signerType !== "device" && signerType !== "recovery") {
        return { ok: false, status: 400, error: "invalid signer type" };
    }
    return {
        ok: true,
        value: {
            version: baseVersion + 1,
            prevHash: latest?.documentHash ?? null,
            document,
            documentHash: await sha256Hex(document),
            signerType,
            signerId,
        },
    };
}

async function syncDeviceKeysFromRoster(userId: string, document: string): Promise<void> {
    let parsed: Record<string, unknown> | null = null;
    try {
        parsed = asRecord(JSON.parse(document));
    } catch {
        return;
    }
    const devices = Array.isArray(parsed?.devices) ? parsed.devices : [];
    const now = Date.now();
    for (const item of devices) {
        const row = asRecord(item);
        if (!row) {
            continue;
        }
        const deviceId = str(row.device_id);
        const encPub = str(row.enc_pub);
        const signPub = str(row.sign_pub);
        const status = str(row.status);
        if (!deviceId || !isBase64UrlKey(encPub) || !isBase64UrlKey(signPub)) {
            continue;
        }
        if (status === "active") {
            const approvedAt = num(row.approved_at) ?? now;
            await d1Run(
                `INSERT INTO device_crypto_keys
                    (device_id, user_id, enc_pub, sign_pub, status, created_at, approved_at, revoked_at)
                 VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)
                 ON CONFLICT(device_id) DO UPDATE SET
                    user_id = excluded.user_id,
                    enc_pub = excluded.enc_pub,
                    sign_pub = excluded.sign_pub,
                    status = 'active',
                    approved_at = excluded.approved_at,
                    revoked_at = NULL`,
                deviceId,
                userId,
                encPub,
                signPub,
                now,
                approvedAt,
            );
        } else if (status === "revoked") {
            await d1Run(
                `UPDATE device_crypto_keys
                 SET status = 'revoked', revoked_at = coalesce(revoked_at, ?)
                 WHERE device_id = ? AND user_id = ?`,
                now,
                deviceId,
                userId,
            );
        }
    }
}

// 기기 공개키 등록(신규/pending). 이미 active인 기기는 덮어쓰지 않는다.
e2ee.post("/device-keys", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    let body: { encPub?: unknown; signPub?: unknown };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    if (!isBase64UrlKey(body.encPub) || !isBase64UrlKey(body.signPub)) {
        return getBaseResponse({ success: false, status: 400, error: "valid encPub and signPub are required" });
    }
    const existing = await d1First<{ status: string }>(
        `SELECT status FROM device_crypto_keys WHERE device_id = ? AND user_id = ? LIMIT 1`,
        deviceId,
        userId,
    );
    if (existing?.status === "active") {
        return getBaseResponse({
            success: false,
            status: 409,
            error: "device already has an active key; use link approval to replace it",
        });
    }
    if (existing?.status === "revoked") {
        return getBaseResponse({ success: false, status: 403, error: "device has been revoked" });
    }
    const now = Date.now();
    await d1Run(
        `INSERT INTO device_crypto_keys
            (device_id, user_id, enc_pub, sign_pub, status, created_at, approved_at, revoked_at)
         VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL)
         ON CONFLICT(device_id) DO UPDATE SET
            user_id = excluded.user_id,
            enc_pub = excluded.enc_pub,
            sign_pub = excluded.sign_pub,
            status = 'pending',
            revoked_at = NULL`,
        deviceId,
        userId,
        body.encPub,
        body.signPub,
        now,
    );
    return getBaseResponse({
        success: true,
        status: 201,
        data: { deviceId, encPub: body.encPub, signPub: body.signPub, status: "pending" },
    });
});

e2ee.get("/device-keys", async (c) => {
    const userId = c.get("userId");
    const rows = await d1All<{
        deviceId: string;
        encPub: string;
        signPub: string;
        status: string;
        approvedAt: number | null;
        revokedAt: number | null;
    }>(
        `SELECT device_id AS deviceId, enc_pub AS encPub, sign_pub AS signPub,
                status, approved_at AS approvedAt, revoked_at AS revokedAt
         FROM device_crypto_keys
         WHERE user_id = ?`,
        userId,
    );
    return getBaseResponse({ success: true, status: 200, data: { devices: rows } });
});

e2ee.get("/roster", async (c) => {
    const userId = c.get("userId");
    const row = await latestRoster(userId);
    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            roster: row
                ? {
                      rosterVersion: row.rosterVersion,
                      prevHash: row.prevHash,
                      document: row.document,
                      documentHash: row.documentHash,
                      signerType: row.signerType,
                      signerId: row.signerId,
                      createdAt: row.createdAt,
                  }
                : null,
        },
    });
});

e2ee.put("/roster", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    let body: {
        baseRosterVersion?: unknown;
        document?: unknown;
        signerType?: unknown;
        signerId?: unknown;
    };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const prepared = await prepareRoster(
        userId,
        deviceId,
        int(body.baseRosterVersion),
        str(body.document),
        str(body.signerType),
        str(body.signerId),
    );
    if (!prepared.ok) {
        return getBaseResponse({ success: false, status: prepared.status, error: prepared.error });
    }
    const value = prepared.value;
    const now = Date.now();
    try {
        await d1Run(
            `INSERT INTO device_rosters
                (user_id, roster_version, prev_hash, document, document_hash, signer_type, signer_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            userId,
            value.version,
            value.prevHash,
            value.document,
            value.documentHash,
            value.signerType,
            value.signerId,
            now,
        );
    } catch {
        return getBaseResponse({ success: false, status: 409, error: "roster version conflict" });
    }
    await syncDeviceKeysFromRoster(userId, value.document);
    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            rosterVersion: value.version,
            prevHash: value.prevHash,
            document: value.document,
            documentHash: value.documentHash,
            signerType: value.signerType,
            signerId: value.signerId,
            createdAt: now,
        },
    });
});

e2ee.get("/recovery", async (c) => {
    const userId = c.get("userId");
    const row = await d1First<{
        recoveryKeyId: string;
        encPub: string;
        signPub: string;
        kdfParams: string;
        salt: string;
        wrapNonce: string;
        wrapCiphertext: string;
        status: string;
        createdAt: number;
    }>(
        `SELECT recovery_key_id AS recoveryKeyId, enc_pub AS encPub, sign_pub AS signPub,
                kdf_params AS kdfParams, salt, wrap_nonce AS wrapNonce,
                wrap_ciphertext AS wrapCiphertext, status, created_at AS createdAt
         FROM recovery_keys
         WHERE user_id = ? AND status = 'active'
         ORDER BY created_at DESC
         LIMIT 1`,
        userId,
    );
    return getBaseResponse({ success: true, status: 200, data: { recovery: row } });
});

e2ee.put("/recovery", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    let body: Record<string, unknown>;
    try {
        body = (await c.req.json()) as Record<string, unknown>;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const kdf = asRecord(body.kdf);
    const params = asRecord(kdf?.params);
    const wrap = asRecord(body.wrap);
    const recoveryKeyId = str(body.recovery_key_id) ?? str(body.recoveryKeyId) ?? randomUUID();
    const encPub = str(body.enc_pub) ?? str(body.encPub);
    const signPub = str(body.sign_pub) ?? str(body.signPub);
    const salt = str(kdf?.salt);
    const iv = str(wrap?.iv);
    const ct = str(wrap?.ct);
    if (
        !isBase64UrlKey(encPub) ||
        !isBase64UrlKey(signPub) ||
        !params ||
        int(params.m) === null ||
        int(params.t) === null ||
        int(params.p) === null ||
        !isPlainString(salt, 128) ||
        !isPlainString(iv, 128) ||
        !isPlainString(ct, 4096)
    ) {
        return getBaseResponse({ success: false, status: 400, error: "invalid recovery record" });
    }
    const existing = await d1First<{ n: number }>(
        `SELECT 1 AS n FROM recovery_keys WHERE user_id = ? AND status = 'active' LIMIT 1`,
        userId,
    );
    if (!(await isActiveDevice(userId, deviceId)) && existing) {
        return getBaseResponse({ success: false, status: 403, error: "active device required" });
    }
    const now = Date.now();
    await d1Run(
        `UPDATE recovery_keys SET status = 'retired', retired_at = ?
         WHERE user_id = ? AND status = 'active'`,
        now,
        userId,
    );
    await d1Run(
        `INSERT INTO recovery_keys
            (recovery_key_id, user_id, enc_pub, sign_pub, kdf_params, salt,
             wrap_nonce, wrap_ciphertext, status, created_at, retired_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL)`,
        recoveryKeyId,
        userId,
        encPub,
        signPub,
        JSON.stringify({ m: params.m, t: params.t, p: params.p }),
        salt,
        iv,
        ct,
        now,
    );
    return getBaseResponse({
        success: true,
        status: 200,
        data: { recoveryKeyId, encPub, signPub, status: "active", createdAt: now },
    });
});

e2ee.post("/link-requests", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    let body: {
        requestId?: unknown;
        encPub?: unknown;
        signPub?: unknown;
        ephemeralPub?: unknown;
        nonce?: unknown;
        baseRosterVersion?: unknown;
        signedRequest?: unknown;
        ttlSec?: unknown;
    };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const baseRosterVersion = int(body.baseRosterVersion);
    const requestId = str(body.requestId) ?? randomUUID();
    const ttlRaw = int(body.ttlSec) ?? 300;
    const ttlSec = Math.min(600, Math.max(30, ttlRaw));
    if (
        baseRosterVersion === null ||
        baseRosterVersion < 0 ||
        !isBase64UrlKey(body.encPub) ||
        !isBase64UrlKey(body.signPub) ||
        !isBase64UrlKey(body.ephemeralPub) ||
        !isPlainString(body.nonce, 512) ||
        !isPlainString(body.signedRequest, 64_000)
    ) {
        return getBaseResponse({ success: false, status: 400, error: "invalid link request fields" });
    }
    const latest = await latestRoster(userId);
    if (baseRosterVersion !== (latest?.rosterVersion ?? 0)) {
        return getBaseResponse({ success: false, status: 409, error: "roster version conflict" });
    }
    const pendingCount = await d1First<{ n: number }>(
        `SELECT COUNT(*) AS n FROM device_link_requests
         WHERE user_id = ? AND status = 'pending' AND expires_at > ?`,
        userId,
        Date.now(),
    );
    if (Number(pendingCount?.n ?? 0) >= 5) {
        return getBaseResponse({ success: false, status: 429, error: "too many pending link requests" });
    }
    const now = Date.now();
    const expiresAt = now + ttlSec * 1000;
    await d1Run(
        `INSERT INTO device_link_requests
            (request_id, user_id, new_device_id, enc_pub, sign_pub, ephemeral_pub, nonce,
             base_roster_version, signed_request, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        requestId,
        userId,
        deviceId,
        body.encPub,
        body.signPub,
        body.ephemeralPub,
        body.nonce,
        baseRosterVersion,
        body.signedRequest,
        expiresAt,
        now,
    );
    await d1Run(
        `INSERT INTO device_crypto_keys
            (device_id, user_id, enc_pub, sign_pub, status, created_at)
         SELECT ?, ?, ?, ?, 'pending', ?
         WHERE NOT EXISTS (
            SELECT 1 FROM device_crypto_keys WHERE device_id = ?
         )`,
        deviceId,
        userId,
        body.encPub,
        body.signPub,
        now,
        deviceId,
    );
    notifyInBackground(c.executionCtx, userId, {
        kind: "link-request",
        id: requestId,
        from: deviceId,
    });
    return getBaseResponse({
        success: true,
        status: 201,
        data: {
            requestId,
            newDeviceId: deviceId,
            encPub: body.encPub,
            signPub: body.signPub,
            ephemeralPub: body.ephemeralPub,
            nonce: body.nonce,
            baseRosterVersion,
            signedRequest: body.signedRequest,
            status: "pending",
            expiresAt,
            createdAt: now,
        },
    });
});

e2ee.get("/link-requests", async (c) => {
    const userId = c.get("userId");
    const now = Date.now();
    await d1Run(
        `UPDATE device_link_requests SET status = 'expired', resolved_at = ?
         WHERE user_id = ? AND status = 'pending' AND expires_at <= ?`,
        now,
        userId,
        now,
    );
    const status = c.req.query("status") ?? "pending";
    const rows = await d1All<{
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
    }>(
        `SELECT request_id AS requestId, new_device_id AS newDeviceId,
                enc_pub AS encPub, sign_pub AS signPub, ephemeral_pub AS ephemeralPub,
                nonce, base_roster_version AS baseRosterVersion, signed_request AS signedRequest,
                status, expires_at AS expiresAt, created_at AS createdAt,
                resolved_at AS resolvedAt, resolved_by_device_id AS resolvedByDeviceId
         FROM device_link_requests
         WHERE user_id = ? AND (? = 'all' OR status = ?)
         ORDER BY created_at DESC
         LIMIT 50`,
        userId,
        status,
        status,
    );
    return getBaseResponse({ success: true, status: 200, data: { requests: rows } });
});

e2ee.post("/link-requests/:id/cancel", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const requestId = c.req.param("id");
    const request = await d1First<{ newDeviceId: string; status: string }>(
        `SELECT new_device_id AS newDeviceId, status
         FROM device_link_requests
         WHERE request_id = ? AND user_id = ?
         LIMIT 1`,
        requestId,
        userId,
    );
    if (!request) {
        return getBaseResponse({ success: false, status: 404, error: "link request not found" });
    }
    const requester = request.newDeviceId === deviceId;
    if (!requester && !(await isActiveDevice(userId, deviceId))) {
        return getBaseResponse({ success: false, status: 403, error: "active device required" });
    }
    if (request.status !== "pending") {
        return getBaseResponse({ success: false, status: 409, error: "request is not pending" });
    }
    const now = Date.now();
    const updated = await d1All<{ requestId: string }>(
        `UPDATE device_link_requests
         SET status = 'cancelled', resolved_at = ?
         WHERE request_id = ? AND user_id = ? AND status = 'pending'
         RETURNING request_id AS requestId`,
        now,
        requestId,
        userId,
    );
    if (updated.length === 0) {
        return getBaseResponse({ success: false, status: 409, error: "request is not pending" });
    }
    notifyInBackground(c.executionCtx, userId, {
        kind: "link-resolved",
        id: requestId,
        from: deviceId,
    });
    return getBaseResponse({ success: true, status: 200, data: { requestId, status: "cancelled" } });
});

e2ee.post("/link-requests/:id/approve", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const requestId = c.req.param("id");
    if (!(await isActiveDevice(userId, deviceId))) {
        return getBaseResponse({ success: false, status: 403, error: "active device required" });
    }
    let body: {
        baseRosterVersion?: unknown;
        document?: unknown;
        signerType?: unknown;
        signerId?: unknown;
        envelopes?: unknown;
    };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const request = await d1First<{
        requestId: string;
        newDeviceId: string;
        encPub: string;
        signPub: string;
        baseRosterVersion: number;
        status: string;
        expiresAt: number;
    }>(
        `SELECT request_id AS requestId, new_device_id AS newDeviceId, enc_pub AS encPub,
                sign_pub AS signPub, base_roster_version AS baseRosterVersion,
                status, expires_at AS expiresAt
         FROM device_link_requests
         WHERE request_id = ? AND user_id = ?
         LIMIT 1`,
        requestId,
        userId,
    );
    if (!request) {
        return getBaseResponse({ success: false, status: 404, error: "link request not found" });
    }
    const now = Date.now();
    if (request.status !== "pending" || request.expiresAt <= now) {
        return getBaseResponse({ success: false, status: 409, error: "link request is no longer pending" });
    }
    const baseVersion = int(body.baseRosterVersion);
    if (baseVersion === null || baseVersion !== request.baseRosterVersion) {
        return getBaseResponse({ success: false, status: 409, error: "roster version mismatch" });
    }
    const prepared = await prepareRoster(
        userId,
        deviceId,
        baseVersion,
        str(body.document),
        str(body.signerType),
        str(body.signerId),
    );
    if (!prepared.ok) {
        return getBaseResponse({ success: false, status: prepared.status, error: prepared.error });
    }
    const value = prepared.value;
    const envelopes = Array.isArray(body.envelopes) ? body.envelopes : [];
    const parsedEnvelopes: {
        sessionId: string;
        shareId: string;
        shareEpoch: number;
        keyVersion: number;
        envelope: string;
    }[] = [];
    for (const item of envelopes) {
        const row = asRecord(item);
        if (!row) {
            return getBaseResponse({ success: false, status: 400, error: "invalid envelope row" });
        }
        const sessionId = str(row.sessionId);
        const shareId = str(row.shareId);
        const shareEpoch = int(row.shareEpoch);
        const keyVersion = int(row.keyVersion);
        const envelope = str(row.envelope);
        if (!sessionId || !shareId || shareEpoch === null || keyVersion === null || !envelope) {
            return getBaseResponse({ success: false, status: 400, error: "invalid envelope row" });
        }
        parsedEnvelopes.push({ sessionId, shareId, shareEpoch, keyVersion, envelope });
    }

    const db = getD1();
    const statements = [
        db
            .prepare(
                `UPDATE device_link_requests
                 SET status = 'approved', resolved_at = ?, resolved_by_device_id = ?
                 WHERE request_id = ? AND user_id = ? AND status = 'pending'
                   AND expires_at > ? AND base_roster_version = ?`,
            )
            .bind(now, deviceId, requestId, userId, now, baseVersion),
        db
            .prepare(
                `INSERT INTO device_rosters
                    (user_id, roster_version, prev_hash, document, document_hash, signer_type, signer_id, created_at)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?
                 WHERE EXISTS (
                    SELECT 1 FROM device_link_requests
                    WHERE request_id = ? AND user_id = ? AND status = 'approved'
                      AND resolved_by_device_id = ? AND resolved_at = ?
                 )`,
            )
            .bind(
                userId,
                value.version,
                value.prevHash,
                value.document,
                value.documentHash,
                value.signerType,
                value.signerId,
                now,
                requestId,
                userId,
                deviceId,
                now,
            ),
        db
            .prepare(
                `INSERT INTO device_crypto_keys
                    (device_id, user_id, enc_pub, sign_pub, status, created_at, approved_at, revoked_at)
                 SELECT ?, ?, ?, ?, 'active', ?, ?, NULL
                 WHERE EXISTS (
                    SELECT 1 FROM device_link_requests
                    WHERE request_id = ? AND user_id = ? AND status = 'approved'
                      AND resolved_by_device_id = ? AND resolved_at = ?
                 )
                 ON CONFLICT(device_id) DO UPDATE SET
                    user_id = excluded.user_id,
                    enc_pub = excluded.enc_pub,
                    sign_pub = excluded.sign_pub,
                    status = 'active',
                    approved_at = excluded.approved_at,
                    revoked_at = NULL`,
            )
            .bind(
                request.newDeviceId,
                userId,
                request.encPub,
                request.signPub,
                now,
                now,
                requestId,
                userId,
                deviceId,
                now,
            ),
    ];
    for (const env of parsedEnvelopes) {
        statements.push(
            db
                .prepare(
                    `INSERT INTO session_key_envelopes
                        (user_id, session_id, share_id, share_epoch, key_version,
                         recipient_type, recipient_id, envelope, sender_device_id, created_at)
                     SELECT ?, ?, ?, ?, ?, 'device', ?, ?, ?, ?
                     WHERE EXISTS (
                        SELECT 1 FROM device_link_requests
                        WHERE request_id = ? AND user_id = ? AND status = 'approved'
                          AND resolved_by_device_id = ? AND resolved_at = ?
                     )
                     ON CONFLICT(session_id, share_id, share_epoch, key_version, recipient_type, recipient_id)
                     DO UPDATE SET envelope = excluded.envelope,
                                   sender_device_id = excluded.sender_device_id,
                                   created_at = excluded.created_at`,
                )
                .bind(
                    userId,
                    env.sessionId,
                    env.shareId,
                    env.shareEpoch,
                    env.keyVersion,
                    request.newDeviceId,
                    env.envelope,
                    deviceId,
                    now,
                    requestId,
                    userId,
                    deviceId,
                    now,
                ),
        );
    }
    try {
        const results = await db.batch(statements);
        const changed = results[0]?.meta?.changes ?? 0;
        if (Number(changed) !== 1) {
            return getBaseResponse({ success: false, status: 409, error: "link request already resolved" });
        }
    } catch {
        return getBaseResponse({ success: false, status: 409, error: "link approval conflict" });
    }
    await syncDeviceKeysFromRoster(userId, value.document);
    notifyInBackground(c.executionCtx, userId, {
        kind: "link-resolved",
        id: requestId,
        from: deviceId,
    });
    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            requestId,
            newDeviceId: request.newDeviceId,
            status: "approved",
            rosterVersion: value.version,
            envelopedSessions: parsedEnvelopes.length,
        },
    });
});

e2ee.get("/envelopes", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const sessionId = c.req.query("sessionId");
    const shareId = c.req.query("shareId");
    const shareEpoch = Number(c.req.query("shareEpoch") ?? 0);
    const keyVersion = Number(c.req.query("keyVersion") ?? 0);
    const recipientType = c.req.query("recipientType") === "recovery" ? "recovery" : "device";
    if (!sessionId || !shareId || !Number.isInteger(shareEpoch) || !Number.isInteger(keyVersion)) {
        return getBaseResponse({ success: false, status: 400, error: "session and share identifiers are required" });
    }
    const share = await d1First<{ encryptionMode: string; shareId: string; shareEpoch: number; keyVersion: number }>(
        `SELECT encryption_mode AS encryptionMode, share_id AS shareId,
                share_epoch AS shareEpoch, key_version AS keyVersion
         FROM session_share
         WHERE user_id = ? AND session_id = ?`,
        userId,
        sessionId,
    );
    if (
        !share ||
        share.encryptionMode !== "private" ||
        share.shareId !== shareId ||
        share.shareEpoch !== shareEpoch ||
        share.keyVersion !== keyVersion
    ) {
        return getBaseResponse({ success: false, status: 404, error: "share not found" });
    }
    if (recipientType === "recovery") {
        const rows = await d1All<{
            recipientId: string;
            envelope: string;
            senderDeviceId: string | null;
        }>(
            `SELECT recipient_id AS recipientId, envelope, sender_device_id AS senderDeviceId
             FROM session_key_envelopes
             WHERE user_id = ? AND session_id = ? AND share_id = ?
               AND share_epoch = ? AND key_version = ? AND recipient_type = 'recovery'`,
            userId,
            sessionId,
            shareId,
            shareEpoch,
            keyVersion,
        );
        return getBaseResponse({ success: true, status: 200, data: { envelopes: rows } });
    }
    const row = await d1First<{ envelope: string; senderDeviceId: string | null }>(
        `SELECT envelope, sender_device_id AS senderDeviceId FROM session_key_envelopes
         WHERE user_id = ? AND session_id = ? AND share_id = ?
           AND share_epoch = ? AND key_version = ?
           AND recipient_type = 'device' AND recipient_id = ?
         LIMIT 1`,
        userId,
        sessionId,
        shareId,
        shareEpoch,
        keyVersion,
        deviceId,
    );
    return getBaseResponse({
        success: true,
        status: 200,
        data: {
            envelope: row?.envelope ?? null,
            senderDeviceId: row?.senderDeviceId ?? null,
        },
    });
});

e2ee.put("/envelopes", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    if (!(await isActiveDevice(userId, deviceId))) {
        return getBaseResponse({ success: false, status: 403, error: "active device required" });
    }
    let body: {
        sessionId?: unknown;
        shareId?: unknown;
        shareEpoch?: unknown;
        keyVersion?: unknown;
        envelopes?: unknown;
    };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const sessionId = str(body.sessionId);
    const shareId = str(body.shareId);
    const shareEpoch = int(body.shareEpoch);
    const keyVersion = int(body.keyVersion);
    if (!sessionId || !shareId || shareEpoch === null || keyVersion === null) {
        return getBaseResponse({ success: false, status: 400, error: "sessionId, shareId, shareEpoch, keyVersion are required" });
    }
    const share = await d1First<{ encryptionMode: string; shareId: string; shareEpoch: number; keyVersion: number }>(
        `SELECT encryption_mode AS encryptionMode, share_id AS shareId,
                share_epoch AS shareEpoch, key_version AS keyVersion
         FROM session_share
         WHERE user_id = ? AND session_id = ?`,
        userId,
        sessionId,
    );
    if (
        !share ||
        share.encryptionMode !== "private" ||
        share.shareId !== shareId ||
        share.shareEpoch !== shareEpoch ||
        share.keyVersion !== keyVersion
    ) {
        return getBaseResponse({ success: false, status: 409, error: "share/epoch mismatch" });
    }
    const rows = Array.isArray(body.envelopes) ? body.envelopes : [];
    const now = Date.now();
    let stored = 0;
    for (const item of rows) {
        const row = asRecord(item);
        if (!row) {
            return getBaseResponse({ success: false, status: 400, error: "invalid envelope row" });
        }
        const recipientType = row.recipientType === "recovery" ? "recovery" : row.recipientType === "device" ? "device" : null;
        const recipientId = str(row.recipientId);
        const envelope = str(row.envelope);
        if (!recipientType || !recipientId || !envelope) {
            return getBaseResponse({ success: false, status: 400, error: "invalid envelope row" });
        }
        await d1Run(
            `INSERT INTO session_key_envelopes
                (user_id, session_id, share_id, share_epoch, key_version,
                 recipient_type, recipient_id, envelope, sender_device_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(session_id, share_id, share_epoch, key_version, recipient_type, recipient_id)
             DO UPDATE SET envelope = excluded.envelope,
                           sender_device_id = excluded.sender_device_id,
                           created_at = excluded.created_at`,
            userId,
            sessionId,
            shareId,
            shareEpoch,
            keyVersion,
            recipientType,
            recipientId,
            envelope,
            deviceId,
            now,
        );
        stored += 1;
    }
    return getBaseResponse({ success: true, status: 200, data: { stored } });
});

e2ee.post("/sessions/:sessionId/rotate/prepare", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const sessionId = c.req.param("sessionId");
    if (!(await isActiveDevice(userId, deviceId))) {
        return getBaseResponse({ success: false, status: 403, error: "active device required" });
    }
    let body: { shareId?: unknown; baseEpoch?: unknown };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const shareId = str(body.shareId);
    const baseEpoch = int(body.baseEpoch);
    if (!shareId || baseEpoch === null) {
        return getBaseResponse({ success: false, status: 400, error: "shareId and baseEpoch are required" });
    }
    const share = await d1First<{
        encryptionMode: string;
        shareId: string | null;
        shareEpoch: number;
        keyVersion: number;
        rotationState: string | null;
    }>(
        `SELECT encryption_mode AS encryptionMode, share_id AS shareId, share_epoch AS shareEpoch,
                key_version AS keyVersion, rotation_state AS rotationState
         FROM session_share
         WHERE user_id = ? AND session_id = ?`,
        userId,
        sessionId,
    );
    if (
        !share ||
        share.encryptionMode !== "private" ||
        share.shareId !== shareId ||
        share.shareEpoch !== baseEpoch
    ) {
        return getBaseResponse({ success: false, status: 409, error: "share/epoch mismatch" });
    }
    if (share.rotationState === "staging") {
        return getBaseResponse({ success: false, status: 409, error: "rotation already in progress" });
    }
    const now = Date.now();
    const nextEpoch = baseEpoch + 1;
    const nextKeyVersion = share.keyVersion + 1;
    const db = getD1();
    try {
        await db.batch([
            db
                .prepare(
                    `UPDATE session_share SET rotation_state = 'staging', updated_at = ?
                     WHERE user_id = ? AND session_id = ? AND share_id = ? AND share_epoch = ?
                       AND coalesce(rotation_state, 'active') != 'staging'`,
                )
                .bind(now, userId, sessionId, shareId, baseEpoch),
            db
                .prepare(
                    `INSERT INTO session_epochs
                        (user_id, session_id, share_id, share_epoch, key_version, status, base_epoch, created_at)
                     SELECT ?, ?, ?, ?, ?, 'staging', ?, ?
                     WHERE EXISTS (
                        SELECT 1 FROM session_share
                        WHERE user_id = ? AND session_id = ? AND share_id = ? AND share_epoch = ?
                          AND rotation_state = 'staging'
                     )`,
                )
                .bind(
                    userId,
                    sessionId,
                    shareId,
                    nextEpoch,
                    nextKeyVersion,
                    baseEpoch,
                    now,
                    userId,
                    sessionId,
                    shareId,
                    baseEpoch,
                ),
        ]);
    } catch {
        return getBaseResponse({ success: false, status: 409, error: "rotation conflict" });
    }
    return getBaseResponse({
        success: true,
        status: 200,
        data: { sessionId, shareId, baseEpoch, shareEpoch: nextEpoch, keyVersion: nextKeyVersion, status: "staging" },
    });
});

e2ee.post("/sessions/:sessionId/rotate/activate", async (c) => {
    const userId = c.get("userId");
    const deviceId = c.get("deviceId");
    const sessionId = c.req.param("sessionId");
    if (!(await isActiveDevice(userId, deviceId))) {
        return getBaseResponse({ success: false, status: 403, error: "active device required" });
    }
    let body: { shareId?: unknown; shareEpoch?: unknown; keyVersion?: unknown; manifestHash?: unknown };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const shareId = str(body.shareId);
    const shareEpoch = int(body.shareEpoch);
    const keyVersion = int(body.keyVersion);
    if (!shareId || shareEpoch === null || keyVersion === null) {
        return getBaseResponse({ success: false, status: 400, error: "shareId, shareEpoch, keyVersion are required" });
    }
    const now = Date.now();
    const db = getD1();
    const statements = [
        db
            .prepare(
                `UPDATE session_share
                 SET share_epoch = ?, key_version = ?, rotation_state = 'active', updated_at = ?
                 WHERE user_id = ? AND session_id = ? AND share_id = ? AND share_epoch = ?
                   AND rotation_state = 'staging'
                   AND EXISTS (
                    SELECT 1 FROM session_epochs
                    WHERE user_id = ? AND session_id = ? AND share_id = ?
                      AND share_epoch = ? AND key_version = ? AND status = 'staging'
                   )`,
            )
            .bind(
                shareEpoch,
                keyVersion,
                now,
                userId,
                sessionId,
                shareId,
                shareEpoch - 1,
                userId,
                sessionId,
                shareId,
                shareEpoch,
                keyVersion,
            ),
        db
            .prepare(
                `UPDATE session_epochs
                 SET status = 'active', activated_at = ?, manifest_hash = coalesce(?, manifest_hash)
                 WHERE user_id = ? AND session_id = ? AND share_id = ?
                   AND share_epoch = ? AND key_version = ? AND status = 'staging'
                   AND EXISTS (
                    SELECT 1 FROM session_share
                    WHERE user_id = ? AND session_id = ? AND share_id = ? AND share_epoch = ?
                      AND rotation_state = 'active'
                   )`,
            )
            .bind(
                now,
                str(body.manifestHash),
                userId,
                sessionId,
                shareId,
                shareEpoch,
                keyVersion,
                userId,
                sessionId,
                shareId,
                shareEpoch,
            ),
        db
            .prepare(
                `UPDATE session_epochs SET status = 'retired'
                 WHERE user_id = ? AND session_id = ? AND share_id = ?
                   AND share_epoch < ? AND status != 'retired'
                   AND EXISTS (
                    SELECT 1 FROM session_share
                    WHERE user_id = ? AND session_id = ? AND share_id = ? AND share_epoch = ?
                      AND rotation_state = 'active'
                   )`,
            )
            .bind(
                userId,
                sessionId,
                shareId,
                shareEpoch,
                userId,
                sessionId,
                shareId,
                shareEpoch,
            ),
        db
            .prepare(
                `DELETE FROM session_key_envelopes
                 WHERE user_id = ? AND session_id = ? AND share_id = ?
                   AND share_epoch < ?
                   AND EXISTS (
                    SELECT 1 FROM session_share
                    WHERE user_id = ? AND session_id = ? AND share_id = ? AND share_epoch = ?
                      AND rotation_state = 'active'
                   )`,
            )
            .bind(
                userId,
                sessionId,
                shareId,
                shareEpoch,
                userId,
                sessionId,
                shareId,
                shareEpoch,
            ),
    ];
    try {
        const results = await db.batch(statements);
        if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
            return getBaseResponse({ success: false, status: 409, error: "rotation activation conflict" });
        }
    } catch {
        return getBaseResponse({ success: false, status: 409, error: "rotation activation conflict" });
    }
    // 새 epoch의 전체 스냅샷을 받기 전에 기존 DO 본문을 비우고 새 메타로 초기화한다.
    const reset = await sessionStub(c.env, sessionId).fetch("https://session/init-private", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ shareId, shareEpoch, keyVersion }),
    });
    if (!reset.ok) {
        return getBaseResponse({ success: false, status: 500, error: "session store reset failed" });
    }
    return getBaseResponse({
        success: true,
        status: 200,
        data: { sessionId, shareId, shareEpoch, keyVersion, status: "active" },
    });
});

e2ee.get("/devices", async (c) => {
    const userId = c.get("userId");
    const rows = await d1All<{
        deviceId: string;
        label: string | null;
        status: string;
        lastSeenAt: number | null;
    }>(
        `SELECT k.device_id AS deviceId, d.label, k.status, d.last_seen_at AS lastSeenAt
         FROM device_crypto_keys k
         LEFT JOIN devices d ON d.id = k.device_id AND d.user_id = k.user_id
         WHERE k.user_id = ? AND k.status = 'active' AND k.revoked_at IS NULL
         ORDER BY d.last_seen_at DESC NULLS LAST`,
        userId,
    );
    return getBaseResponse({ success: true, status: 200, data: { devices: rows } });
});

e2ee.post("/devices/:deviceId/remove", async (c) => {
    const userId = c.get("userId");
    const requesterDeviceId = c.get("deviceId");
    const targetDeviceId = c.req.param("deviceId");
    if (!(await isActiveDevice(userId, requesterDeviceId))) {
        return getBaseResponse({ success: false, status: 403, error: "active device required" });
    }
    const target = await d1First<{ status: string }>(
        `SELECT status FROM device_crypto_keys
         WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL
         LIMIT 1`,
        userId,
        targetDeviceId,
    );
    if (!target || target.status !== "active") {
        return getBaseResponse({ success: false, status: 404, error: "active device not found" });
    }
    const activeCount = await d1First<{ n: number }>(
        `SELECT COUNT(*) AS n FROM device_crypto_keys
         WHERE user_id = ? AND status = 'active' AND revoked_at IS NULL`,
        userId,
    );
    if (Number(activeCount?.n ?? 0) <= 1) {
        return getBaseResponse({
            success: false,
            status: 409,
            error: "last active device cannot be removed; link or recover another device first",
        });
    }
    let body: {
        baseRosterVersion?: unknown;
        document?: unknown;
        signerType?: unknown;
        signerId?: unknown;
    };
    try {
        body = (await c.req.json()) as typeof body;
    } catch {
        return getBaseResponse({ success: false, status: 400, error: "invalid JSON body" });
    }
    const prepared = await prepareRoster(
        userId,
        requesterDeviceId,
        int(body.baseRosterVersion),
        str(body.document),
        str(body.signerType),
        str(body.signerId),
    );
    if (!prepared.ok) {
        return getBaseResponse({ success: false, status: prepared.status, error: prepared.error });
    }
    const value = prepared.value;
    const now = Date.now();
    try {
        await d1Run(
            `INSERT INTO device_rosters
                (user_id, roster_version, prev_hash, document, document_hash, signer_type, signer_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            userId,
            value.version,
            value.prevHash,
            value.document,
            value.documentHash,
            value.signerType,
            value.signerId,
            now,
        );
    } catch {
        return getBaseResponse({ success: false, status: 409, error: "roster version conflict" });
    }
    await d1Run(
        `UPDATE device_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`,
        now,
        targetDeviceId,
    );
    await d1Run(
        `UPDATE commands SET status = 'expired', done_at = ?, result = 'device removed'
         WHERE device_id = ? AND status IN ('pending', 'delivered')`,
        now,
        targetDeviceId,
    );
    await d1Run(
        `UPDATE devices SET unlinked_at = ? WHERE id = ? AND user_id = ?`,
        now,
        targetDeviceId,
        userId,
    );
    await d1Run(
        `UPDATE device_crypto_keys SET status = 'revoked', revoked_at = ?
         WHERE device_id = ? AND user_id = ? AND status != 'revoked'`,
        now,
        targetDeviceId,
        userId,
    );
    await d1Run(
        `UPDATE device_link_requests SET status = 'cancelled', resolved_at = ?
         WHERE user_id = ? AND new_device_id = ? AND status = 'pending'`,
        now,
        userId,
        targetDeviceId,
    );
    // 제거된 기기는 완전히 unlink한다. 재로그인해도 기존 공유 세션에 자동 연결되지 않는다.
    await d1Run("DELETE FROM session_link WHERE user_id = ? AND device_id = ?", userId, targetDeviceId);
    await d1Run("DELETE FROM device_cursor WHERE user_id = ? AND device_id = ?", userId, targetDeviceId);
    await syncDeviceKeysFromRoster(userId, value.document);
    return getBaseResponse({
        success: true,
        status: 200,
        data: { deviceId: targetDeviceId, removed: true, rosterVersion: value.version },
    });
});

export default e2ee;
