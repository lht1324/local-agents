import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const e2ee = require("../dist/e2ee.js");

function seq(start, length) {
    return Uint8Array.from({ length }, (_, index) => (start + index) & 0xff);
}

function hex(value) {
    return Buffer.from(value).toString("hex");
}

function sameBytes(actual, expected) {
    assert.equal(Buffer.from(actual).equals(Buffer.from(expected)), true);
}

test("canonical JSON sorts keys and rejects invalid values", () => {
    assert.equal(e2ee.canonicalJson({ b: 2, a: "hello" }), '{"a":"hello","b":2}');
    assert.equal(
        e2ee.canonicalJson({ z: [{ b: 1, a: 2 }], a: null }),
        '{"a":null,"z":[{"a":2,"b":1}]}',
    );
    assert.throws(() => e2ee.canonicalJson({ a: undefined }));
    assert.throws(() => e2ee.canonicalJson({ a: Number.NaN }));
});

test("seed derivation produces fixed X25519 and Ed25519 public keys", () => {
    const seed = seq(0, 32);
    const device = e2ee.deriveDeviceKeys(seed);
    const recovery = e2ee.deriveRecoveryKeys(seed);

    assert.equal(device.enc.publicKeyB64, "ef5DOB1L9l_hZPee0CIqyP2cGDymkLRgjqca7ApEpkA");
    assert.equal(device.sign.publicKeyB64, "Wr0QydCQFpi9juCRBq9sxT_eGAzwvE0SQry4N_RT-xk");
    assert.equal(recovery.enc.publicKeyB64, "xMwv3eLuqNjtF1qte6thVzxmSJPSY8OdlalUGcbX-Qo");
    assert.equal(recovery.sign.publicKeyB64, "nnCASHHg92D39mm-mfA3nTkcCQLTZrDHJAMupxeTHoc");

    // 다시 파생해도 같아야 한다.
    assert.equal(e2ee.deriveDeviceKeys(seed).enc.publicKeyB64, device.enc.publicKeyB64);
    assert.equal(e2ee.deriveDeviceKeys(seed).sign.publicKeyB64, device.sign.publicKeyB64);
});

test("Ed25519 signing and verification use fixed vectors", () => {
    const keys = e2ee.deriveDeviceKeys(seq(0, 32));
    const value = { b: 2, a: "hello" };
    const signature = e2ee.signCanonical(keys.sign.privateKey, value);

    assert.equal(
        signature,
        "-hqnzbafGbBgxziO7-Wo09-yZl6qXlhRey_-mnn-5xQj3OzWLkBQkDqrPzdfZGB0m99VSAaRpkMQ7myKY2CZBA",
    );
    assert.equal(e2ee.verifyCanonical(keys.sign.publicKey, value, signature), true);
    assert.equal(e2ee.verifyCanonical(keys.sign.publicKey, { b: 2, a: "hell0" }, signature), false);
    assert.equal(e2ee.verifyCanonical(keys.sign.publicKey, value, `${signature}A`), false);
});

test("content AES-256-GCM matches fixed vector and rejects tampering", () => {
    const key = seq(32, 32);
    const iv = seq(64, 12);
    const aad = e2ee.rowAadBytes({
        userId: "user-1",
        sessionId: "session-1",
        shareId: "share-1",
        shareEpoch: 1,
        keyVersion: 1,
        kind: "message",
        id: "msg-1",
    });
    assert.equal(
        Buffer.from(aad).toString("utf8"),
        '{"domain":"localagents/e2ee/row/v1","id":"msg-1","key_version":1,"kind":"message","session_id":"session-1","share_epoch":1,"share_id":"share-1","user_id":"user-1"}',
    );

    const plaintext = '{"data":"hello","type":"user"}';
    const sealed = e2ee.encryptContent(key, plaintext, aad, { iv });
    assert.equal(
        sealed,
        '{"v":1,"alg":"AES-256-GCM","flags":"-","iv":"QEFCQ0RFRkdISUpL","ct":"uXbZ4CQX5zFwWjVE6SVzXjH65POQYp38G43xckKXUE9zBJ7upDUH-EreGJkuhw"}',
    );
    assert.equal(e2ee.decryptContentText(key, sealed, aad), plaintext);

    const wrongAad = e2ee.rowAadBytes({
        userId: "user-1",
        sessionId: "session-1",
        shareId: "share-1",
        shareEpoch: 1,
        keyVersion: 1,
        kind: "message",
        id: "msg-2",
    });
    assert.throws(() => e2ee.decryptContent(key, sealed, wrongAad));

    const parsed = JSON.parse(sealed);
    parsed.ct = `${parsed.ct.slice(0, -2)}AA`;
    assert.throws(() => e2ee.decryptContent(key, JSON.stringify(parsed), aad));
});

test("content compression flag round-trips", () => {
    const key = seq(32, 32);
    const text = "a".repeat(2000);
    const aad = "compress-test";
    const sealed = e2ee.encryptContent(key, text, aad);
    assert.equal(JSON.parse(sealed).flags, "g");
    assert.equal(e2ee.decryptContentText(key, sealed, aad), text);
});

test("part and state AAD bind identifiers", () => {
    const partAad = e2ee.rowAadBytes({
        userId: "user-1",
        sessionId: "session-1",
        shareId: "share-1",
        shareEpoch: 1,
        keyVersion: 1,
        kind: "part",
        messageId: "msg-1",
        ordinal: 3,
    });
    assert.equal(
        Buffer.from(partAad).toString("utf8"),
        '{"domain":"localagents/e2ee/row/v1","key_version":1,"kind":"part","message_id":"msg-1","ordinal":3,"session_id":"session-1","share_epoch":1,"share_id":"share-1","user_id":"user-1"}',
    );
    const stateAad = e2ee.rowAadBytes({
        userId: "user-1",
        sessionId: "session-1",
        shareId: "share-1",
        shareEpoch: 1,
        keyVersion: 1,
        kind: "state",
    });
    assert.equal(
        Buffer.from(stateAad).toString("utf8"),
        '{"domain":"localagents/e2ee/row/v1","key_version":1,"kind":"state","session_id":"session-1","share_epoch":1,"share_id":"share-1","user_id":"user-1"}',
    );
    assert.throws(() => e2ee.rowAadBytes({
        userId: "user-1",
        sessionId: "session-1",
        shareId: "share-1",
        shareEpoch: 1,
        keyVersion: 1,
        kind: "part",
        messageId: "msg-1",
    }));
});

test("key envelope X25519+HKDF+AES-GCM matches fixed vector", () => {
    const device = e2ee.deriveDeviceKeys(seq(0, 32));
    const contentKey = seq(32, 32);
    const ephemeralPrivateKey = e2ee.loadX25519PrivateKey(seq(96, 32));
    const iv = seq(128, 12);
    const aad = e2ee.envelopeAadBytes({
        userId: "user-1",
        sessionId: "session-1",
        shareId: "share-1",
        shareEpoch: 1,
        keyVersion: 1,
        recipientType: "device",
        recipientId: "device-b",
        senderDeviceId: "device-a",
    });
    assert.equal(
        Buffer.from(aad).toString("utf8"),
        '{"domain":"localagents/e2ee/envelope/v1","key_version":1,"recipient_id":"device-b","recipient_type":"device","sender_device_id":"device-a","session_id":"session-1","share_epoch":1,"share_id":"share-1","user_id":"user-1"}',
    );

    const envelope = e2ee.wrapKey(device.enc.publicKey, contentKey, aad, {
        ephemeralPrivateKey,
        iv,
    });
    assert.equal(
        envelope,
        '{"v":1,"alg":"X25519-HKDF-SHA256-AES-256-GCM","epk":"Z13VdO13iTELPS52gfN5C0ZsdzsVIf7PNld5WDcepS8","iv":"gIGCg4SFhoeIiYqL","ct":"pkkRejSHn8ePoDESadmcJKI7u5UZv2Pl6mWkqEcmUaUlahCRDtdHNcgN9Y7wqvQq"}',
    );

    sameBytes(e2ee.unwrapKey(device.enc.privateKey, envelope, aad), contentKey);

    const wrongDevice = e2ee.deriveDeviceKeys(seq(1, 32));
    assert.throws(() => e2ee.unwrapKey(wrongDevice.enc.privateKey, envelope, aad));

    const wrongAad = e2ee.envelopeAadBytes({
        userId: "user-1",
        sessionId: "session-1",
        shareId: "share-1",
        shareEpoch: 1,
        keyVersion: 1,
        recipientType: "device",
        recipientId: "device-c",
        senderDeviceId: "device-a",
    });
    assert.throws(() => e2ee.unwrapKey(device.enc.privateKey, envelope, wrongAad));
});

test("Argon2id derives fixed KEK and enforces password normalization and limits", async () => {
    const salt = seq(16, 16);
    const params = { m: 8192, t: 1, p: 1 };
    const kek = await e2ee.deriveKek("correct horse battery staple", salt, params);
    assert.equal(hex(kek), "42611acd26ce21c7c0a93ea60bcd781b4edbd5257d085aaacbcd5a334f80bcc6");

    // NFC 정규화: 분해형/조합형이 같은 결과를 내야 한다.
    const composed = "é".repeat(10);
    const decomposed = "e\u0301".repeat(10);
    sameBytes(
        await e2ee.deriveKek(composed, salt, params),
        await e2ee.deriveKek(decomposed, salt, params),
    );
    // 앞뒤 공백은 제거하지 않는다.
    assert.notEqual(
        hex(await e2ee.deriveKek(" aaaaaaaaaa ", salt, params)),
        hex(await e2ee.deriveKek("aaaaaaaaaa", salt, params)),
    );

    assert.throws(() => e2ee.validateRecoveryPassword("short"));
    assert.equal(e2ee.validateRecoveryPassword(" aaaaaaaaaa "), " aaaaaaaaaa ");
    assert.throws(() => e2ee.validateArgon2Params({ m: 1024, t: 1, p: 1 }));
    assert.throws(() => e2ee.validateArgon2Params({ m: 8192, t: 100, p: 1 }));
    await assert.rejects(() => e2ee.deriveKek("correct horse battery staple", seq(16, 15), params));
});

test("recovery record matches fixed vector and opens only with the correct password", async () => {
    const salt = seq(16, 16);
    const params = { m: 8192, t: 1, p: 1 };
    const recoverySeed = seq(160, 32);
    const result = await e2ee.createRecoveryRecord("user-1", "correct horse battery staple", {
        recoverySeed,
        recoveryKeyId: "11111111-2222-4333-8444-555555555555",
        salt,
        params,
        iv: seq(80, 12),
    });

    assert.equal(
        JSON.stringify(result.record),
        '{"v":1,"recovery_key_id":"11111111-2222-4333-8444-555555555555","kdf":{"name":"argon2id","params":{"m":8192,"t":1,"p":1},"salt":"EBESExQVFhcYGRobHB0eHw"},"wrap":{"alg":"AES-256-GCM","iv":"UFFSU1RVVldYWVpb","ct":"zA3GCAabVfYkXmBrH0pN6XiE2Vrso3Hk1QHaaMTavG3V5AEC1Zbka8Ft0w25naMD"},"enc_pub":"m7ykD4CMQvTTwuuYJEkZz0_9lQMIsWxd6J6TlBmvm2Q","sign_pub":"t67BkYajYJHS2ZJ8cjl00LQNtAbNWLrogYHK0mezCII"}',
    );

    const opened = await e2ee.openRecoveryRecord(
        "user-1",
        "correct horse battery staple",
        JSON.stringify(result.record),
    );
    sameBytes(opened.recoverySeed, recoverySeed);
    assert.equal(opened.recoveryKeys.enc.publicKeyB64, result.record.enc_pub);

    await assert.rejects(() =>
        e2ee.openRecoveryRecord("user-1", "wrong password!!!!", result.record),
    );
    await assert.rejects(() =>
        e2ee.openRecoveryRecord("user-2", "correct horse battery staple", result.record),
    );

    const tampered = { ...result.record, recovery_key_id: "22222222-2222-4333-8444-555555555555" };
    await assert.rejects(() =>
        e2ee.openRecoveryRecord("user-1", "correct horse battery staple", tampered),
    );

    const swappedPub = {
        ...result.record,
        enc_pub: e2ee.deriveRecoveryKeys(seq(1, 32)).enc.publicKeyB64,
    };
    await assert.rejects(() =>
        e2ee.openRecoveryRecord("user-1", "correct horse battery staple", swappedPub),
    );
});
