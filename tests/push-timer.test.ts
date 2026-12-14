import crypto from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/database";
import {
  buildVapidAuthHeader,
  encryptWebPushPayload,
  generateVapidKeys,
} from "../src/lib/web-push";
import pushConfigHandler from "../src/pages/api/push/config";
import pushDispatchHandler from "../src/pages/api/push/dispatch";
import pushSubscribeHandler from "../src/pages/api/push/subscribe";
import pushTestHandler from "../src/pages/api/push/test";
import pushTimerHandler from "../src/pages/api/push/timer";
import { createTestUser, invokeHandler } from "./helpers";

function decryptAes128GcmPayload(
  encrypted: Buffer,
  uaPrivateKeyRaw: Buffer,
  uaPublicKeyRaw: Buffer,
  authSecret: Buffer,
): string {
  const salt = encrypted.subarray(0, 16);
  const rs = encrypted.readUInt32BE(16);
  assert.equal(rs, 4096);
  const idlen = encrypted.readUInt8(20);
  assert.equal(idlen, 65);
  const asPublic = encrypted.subarray(21, 21 + idlen);
  const body = encrypted.subarray(21 + idlen);
  const ciphertext = body.subarray(0, -16);
  const tag = body.subarray(-16);

  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivateKeyRaw);
  const sharedSecret = ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaPublicKeyRaw,
    asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16),
  );
  const nonce = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12),
  );

  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  assert.equal(decrypted[decrypted.length - 1], 0x02);
  return decrypted.subarray(0, -1).toString("utf8");
}

describe("Web Push VAPID crypto & lock-screen rest timers", () => {
  let userId = "";
  let cookie = "";
  const origEnv = {
    VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: process.env.VAPID_SUBJECT,
    PUSH_DISPATCH_SECRET: process.env.PUSH_DISPATCH_SECRET,
    PUSH_SCHEDULER_URL: process.env.PUSH_SCHEDULER_URL,
  };

  beforeEach(async () => {
    await db.deleteFrom("user").execute();
    const vapid = generateVapidKeys();
    process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
    process.env.VAPID_SUBJECT = "mailto:test@rationd.app";
    process.env.PUSH_DISPATCH_SECRET = "test-dispatch-secret-0123456789";
    delete process.env.PUSH_SCHEDULER_URL;

    const u = await createTestUser("push@example.com", "password123");
    userId = u.id;
    cookie = u.cookie;
  });

  afterEach(() => {
    if (origEnv.VAPID_PUBLIC_KEY === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = origEnv.VAPID_PUBLIC_KEY;
    if (origEnv.VAPID_PRIVATE_KEY === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = origEnv.VAPID_PRIVATE_KEY;
    if (origEnv.VAPID_SUBJECT === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = origEnv.VAPID_SUBJECT;
    if (origEnv.PUSH_DISPATCH_SECRET === undefined) delete process.env.PUSH_DISPATCH_SECRET;
    else process.env.PUSH_DISPATCH_SECRET = origEnv.PUSH_DISPATCH_SECRET;
    if (origEnv.PUSH_SCHEDULER_URL === undefined) delete process.env.PUSH_SCHEDULER_URL;
    else process.env.PUSH_SCHEDULER_URL = origEnv.PUSH_SCHEDULER_URL;
  });

  it("generates P-256 VAPID keys, signs verifiable ES256 JWTs, and round-trips RFC 8291 encryption", () => {
    const keys = generateVapidKeys();
    const pubRaw = Buffer.from(keys.publicKey, "base64url");
    const privRaw = Buffer.from(keys.privateKey, "base64url");
    assert.equal(pubRaw.length, 65);
    assert.equal(pubRaw[0], 0x04);
    assert.equal(privRaw.length, 32);

    const authHeader = buildVapidAuthHeader("https://web.push.apple.com/QHx1234", {
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      subject: "mailto:admin@rationd.app",
    });
    assert.ok(authHeader.startsWith("vapid t="));
    const jwtPart = authHeader.slice(8).split(", k=")[0];
    const [hB64, pB64, sB64] = jwtPart.split(".");
    const payload = JSON.parse(Buffer.from(pB64, "base64url").toString("utf8")) as {
      aud: string;
      sub: string;
    };
    assert.equal(payload.aud, "https://web.push.apple.com");
    assert.equal(payload.sub, "mailto:admin@rationd.app");

    const verifyKey = crypto.createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: pubRaw.subarray(1, 33).toString("base64url"),
        y: pubRaw.subarray(33, 65).toString("base64url"),
      },
      format: "jwk",
    });
    const sigOk = crypto.verify(
      "sha256",
      Buffer.from(`${hB64}.${pB64}`),
      { key: verifyKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sB64, "base64url"),
    );
    assert.equal(sigOk, true);

    // Subscriber keypair + auth secret
    const uaEcdh = crypto.createECDH("prime256v1");
    uaEcdh.generateKeys();
    const uaPublicRaw = uaEcdh.getPublicKey();
    const uaPrivateRaw = uaEcdh.getPrivateKey();
    const authSecret = crypto.randomBytes(16);

    const messageJson = JSON.stringify({
      title: "Rest complete",
      body: "Time for your next set.",
      url: "/?tab=workout",
    });
    const encrypted = encryptWebPushPayload(
      Buffer.from(messageJson, "utf8"),
      uaPublicRaw.toString("base64url"),
      authSecret.toString("base64url"),
    );

    const decrypted = decryptAes128GcmPayload(encrypted, uaPrivateRaw, uaPublicRaw, authSecret);
    assert.equal(decrypted, messageJson);
  });

  it("validates push subscriptions, blocks SSRF endpoints, and reflects status in /api/push/config", async () => {
    const uaEcdh = crypto.createECDH("prime256v1");
    uaEcdh.generateKeys();
    const validKeys = {
      p256dh: uaEcdh.getPublicKey().toString("base64url"),
      auth: crypto.randomBytes(16).toString("base64url"),
    };

    const ssrf1 = await invokeHandler(pushSubscribeHandler, {
      method: "POST",
      headers: { cookie },
      body: { endpoint: "http://169.254.169.254/latest", keys: validKeys },
    });
    assert.equal(ssrf1.statusCode, 422);

    const ssrf2 = await invokeHandler(pushSubscribeHandler, {
      method: "POST",
      headers: { cookie },
      body: { endpoint: "https://10.0.0.1/push", keys: validKeys },
    });
    assert.equal(ssrf2.statusCode, 422);

    const badKeys = await invokeHandler(pushSubscribeHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc",
        keys: { p256dh: "short", auth: validKeys.auth },
      },
    });
    assert.equal(badKeys.statusCode, 422);

    const subOk = await invokeHandler(pushSubscribeHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc",
        keys: validKeys,
      },
    });
    assert.equal(subOk.statusCode, 200);
    assert.equal(subOk.json<{ ok: boolean }>().ok, true);

    const cfg = await invokeHandler(pushConfigHandler, {
      method: "GET",
      headers: { cookie },
    });
    assert.equal(cfg.statusCode, 200);
    const data = cfg.json<{
      configured: boolean;
      publicKey: string | null;
      subscribed: boolean;
      subscriptionCount: number;
    }>();
    assert.equal(data.configured, true);
    assert.equal(data.subscribed, true);
    assert.equal(data.subscriptionCount, 1);
    assert.equal(data.publicKey, process.env.VAPID_PUBLIC_KEY);
  });

  it("schedules, dispatches atomically without duplicates, prunes 410 subscriptions, cancels, and sends test pushes", async () => {
    const uaEcdh = crypto.createECDH("prime256v1");
    uaEcdh.generateKeys();
    const p256dh = uaEcdh.getPublicKey().toString("base64url");
    const auth = crypto.randomBytes(16).toString("base64url");
    const endpoint = "https://fcm.googleapis.com/fcm/send/sub-device-1";

    await invokeHandler(pushSubscribeHandler, {
      method: "POST",
      headers: { cookie },
      body: { endpoint, keys: { p256dh, auth } },
    });

    // Dispatch auth checks
    const savedSecret = process.env.PUSH_DISPATCH_SECRET;
    delete process.env.PUSH_DISPATCH_SECRET;
    const unconf = await invokeHandler(pushDispatchHandler, { method: "POST" });
    assert.equal(unconf.statusCode, 503);
    process.env.PUSH_DISPATCH_SECRET = savedSecret;

    const unauth = await invokeHandler(pushDispatchHandler, {
      method: "POST",
      headers: { authorization: "Bearer wrong-secret" },
    });
    assert.equal(unauth.statusCode, 401);

    // Schedule due-within-horizon timer (1.5s ahead passes both +1s validation and +2s dispatch window)
    const sched = await invokeHandler(pushTimerHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        timerId: "timer_atomic_01",
        fireAt: new Date(Date.now() + 1500).toISOString(),
        totalSeconds: 90,
      },
    });
    assert.equal(sched.statusCode, 200);
    assert.equal(sched.json<{ scheduled: boolean }>().scheduled, true);

    const originalFetch = globalThis.fetch;
    const outboundCalls: Array<{ url: string; headers: Headers }> = [];
    let nextPushStatus = 201;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      outboundCalls.push({ url, headers: new Headers(init?.headers) });
      return new Response(null, { status: nextPushStatus });
    }) as typeof fetch;

    try {
      // First dispatch delivers 1 push with aes128gcm + Urgency: high + VAPID auth
      const d1 = await invokeHandler(pushDispatchHandler, {
        method: "POST",
        headers: { authorization: `Bearer ${savedSecret}` },
      });
      assert.equal(d1.statusCode, 200);
      assert.deepEqual(d1.json(), { ok: true, dispatched: 1, delivered: 1, pruned: 0 });
      assert.equal(outboundCalls.length, 1);
      assert.equal(outboundCalls[0].url, endpoint);
      assert.equal(outboundCalls[0].headers.get("content-encoding"), "aes128gcm");
      assert.equal(outboundCalls[0].headers.get("urgency"), "high");
      assert.ok(outboundCalls[0].headers.get("authorization")?.startsWith("vapid t="));

      // Repeat dispatch must claim 0 duplicate notifications
      const d2 = await invokeHandler(pushDispatchHandler, {
        method: "POST",
        headers: { authorization: `Bearer ${savedSecret}` },
      });
      assert.equal(d2.statusCode, 200);
      assert.deepEqual(d2.json(), { ok: true, dispatched: 0, delivered: 0, pruned: 0 });
      assert.equal(outboundCalls.length, 1);

      // Test push endpoint delivers notification
      const testRes = await invokeHandler(pushTestHandler, {
        method: "POST",
        headers: { cookie },
      });
      assert.equal(testRes.statusCode, 200);
      assert.deepEqual(testRes.json(), { ok: true, delivered: 1, failed: 0, pruned: 0 });
      assert.equal(outboundCalls.length, 2);

      // Cancelled timer does not dispatch
      const schedCancel = await invokeHandler(pushTimerHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          timerId: "timer_cancel_02",
          fireAt: new Date(Date.now() + 1500).toISOString(),
          totalSeconds: 60,
        },
      });
      assert.equal(schedCancel.statusCode, 200);
      const delTimer = await invokeHandler(pushTimerHandler, {
        method: "DELETE",
        headers: { cookie },
      });
      assert.equal(delTimer.statusCode, 200);

      const dAfterCancel = await invokeHandler(pushDispatchHandler, {
        method: "POST",
        headers: { authorization: `Bearer ${savedSecret}` },
      });
      assert.deepEqual(dAfterCancel.json(), { ok: true, dispatched: 0, delivered: 0, pruned: 0 });

      // 410 Gone prunes expired push subscription from DB
      nextPushStatus = 410;
      await invokeHandler(pushTimerHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          timerId: "timer_prune_03",
          fireAt: new Date(Date.now() + 1500).toISOString(),
          totalSeconds: 60,
        },
      });
      const dPrune = await invokeHandler(pushDispatchHandler, {
        method: "POST",
        headers: { authorization: `Bearer ${savedSecret}` },
      });
      assert.deepEqual(dPrune.json(), { ok: true, dispatched: 1, delivered: 0, pruned: 1 });

      const remainingSubs = await db
        .selectFrom("push_subscription")
        .select("id")
        .where("user_id", "=", userId)
        .execute();
      assert.equal(remainingSubs.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("schedules and cancels via PUSH_SCHEDULER_URL when AWS delivery mode is configured", async () => {
    const uaEcdh = crypto.createECDH("prime256v1");
    uaEcdh.generateKeys();
    await invokeHandler(pushSubscribeHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        endpoint: "https://fcm.googleapis.com/fcm/send/aws-sched-1",
        keys: {
          p256dh: uaEcdh.getPublicKey().toString("base64url"),
          auth: crypto.randomBytes(16).toString("base64url"),
        },
      },
    });

    process.env.PUSH_SCHEDULER_URL = "https://abc123.lambda-url.ap-southeast-2.on.aws/";

    const cfgRes = await invokeHandler(pushConfigHandler, {
      method: "GET",
      headers: { cookie },
    });
    assert.equal(cfgRes.statusCode, 200);
    assert.equal(cfgRes.json<{ deliveryMode: string }>().deliveryMode, "aws");

    const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const parsed = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      calls.push({ url, auth: headers.get("authorization"), body: parsed });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const fireAt = new Date(Date.now() + 90_000).toISOString();
      const schedRes = await invokeHandler(pushTimerHandler, {
        method: "POST",
        headers: { cookie },
        body: { timerId: "aws_timer_1", fireAt, totalSeconds: 90 },
      });
      assert.equal(schedRes.statusCode, 200);
      assert.deepEqual(
        schedRes.json<{ scheduled: boolean; deliveryMode: string }>(),
        { ok: true, scheduled: true, deliveryMode: "aws", timerId: "aws_timer_1", fireAt },
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://abc123.lambda-url.ap-southeast-2.on.aws/");
      assert.equal(calls[0].auth, "Bearer test-dispatch-secret-0123456789");
      assert.deepEqual(calls[0].body, {
        action: "schedule",
        userId,
        timerId: "aws_timer_1",
        fireAt,
      });

      const cancelRes = await invokeHandler(pushTimerHandler, {
        method: "DELETE",
        headers: { cookie },
      });
      assert.equal(cancelRes.statusCode, 200);
      // Allow fire-and-forget microtask to invoke fetch
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1].body, { action: "cancel", userId });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
