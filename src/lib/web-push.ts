import crypto from "node:crypto";
import { assertSafeResolvedHost, validateBaseUrl } from "@/lib/ai-provider";

const NATIVE_FETCH = globalThis.fetch;

export class WebPushError extends Error {
  status: number;
  constructor(message: string, status = 422) {
    super(message);
    this.name = "WebPushError";
    this.status = status;
  }
}

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: PushSubscriptionKeys;
}

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  timerId?: string;
}

export interface PushSendResult {
  ok: boolean;
  status: number;
  gone: boolean;
  error?: string;
}

export interface VapidConfig {
  configured: boolean;
  publicKey: string | null;
  privateKey: string | null;
  subject: string;
}

const DEFAULT_VAPID_SUBJECT = "mailto:noreply@rationd.app";

function normalizeBase64Url(raw: string): string {
  return raw.trim().replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function isValidP256PublicKey(b64u: string): boolean {
  try {
    const buf = Buffer.from(normalizeBase64Url(b64u), "base64url");
    return buf.length === 65 && buf[0] === 0x04;
  } catch {
    return false;
  }
}

function isValidP256PrivateKey(b64u: string): boolean {
  try {
    const buf = Buffer.from(normalizeBase64Url(b64u), "base64url");
    return buf.length === 32;
  } catch {
    return false;
  }
}

function isValidAuthSecret(b64u: string): boolean {
  try {
    const buf = Buffer.from(normalizeBase64Url(b64u), "base64url");
    return buf.length === 16;
  } catch {
    return false;
  }
}

function isValidVapidSubject(raw: string): boolean {
  const s = raw.trim();
  return s.startsWith("mailto:") || s.startsWith("https://");
}

/**
 * Generates an EC P-256 VAPID keypair encoded as raw base64url strings per RFC 8292.
 */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const publicKey = ecdh.getPublicKey().toString("base64url");
  const rawPrivate = ecdh.getPrivateKey();
  // Ensure 32-byte zero-padded big-endian scalar
  const privatePadded = Buffer.alloc(32);
  rawPrivate.copy(privatePadded, Math.max(0, 32 - rawPrivate.length));
  return {
    publicKey,
    privateKey: privatePadded.toString("base64url"),
  };
}

/**
 * Reads and validates server VAPID credentials from environment variables.
 */
export function getVapidConfig(): VapidConfig {
  const rawPub = process.env.VAPID_PUBLIC_KEY?.trim() || "";
  const rawPriv = process.env.VAPID_PRIVATE_KEY?.trim() || "";
  const rawSub = process.env.VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT;
  const subject = isValidVapidSubject(rawSub) ? rawSub : DEFAULT_VAPID_SUBJECT;

  if (!rawPub || !rawPriv) {
    return { configured: false, publicKey: null, privateKey: null, subject };
  }

  const publicKey = normalizeBase64Url(rawPub);
  const privateKey = normalizeBase64Url(rawPriv);
  if (!isValidP256PublicKey(publicKey) || !isValidP256PrivateKey(privateKey)) {
    return { configured: false, publicKey: null, privateKey: null, subject };
  }

  return {
    configured: true,
    publicKey,
    privateKey,
    subject,
  };
}

/**
 * Validates and normalizes an untrusted browser PushSubscription JSON payload.
 */
export function validatePushSubscriptionInput(raw: unknown): PushSubscriptionInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WebPushError("Invalid push subscription body", 400);
  }
  const obj = raw as Record<string, unknown>;
  const rawEndpoint = typeof obj.endpoint === "string" ? obj.endpoint.trim() : "";
  if (!rawEndpoint || rawEndpoint.length > 2048) {
    throw new WebPushError("Valid push endpoint URL is required", 422);
  }

  let parsedEndpoint: URL;
  try {
    validateBaseUrl(rawEndpoint);
    parsedEndpoint = new URL(rawEndpoint);
  } catch (err) {
    throw new WebPushError(
      err instanceof Error ? err.message : "Invalid push endpoint URL",
      422,
    );
  }
  if (parsedEndpoint.protocol !== "https:") {
    throw new WebPushError("Push endpoint must use https://", 422);
  }

  const keysRaw = obj.keys;
  if (!keysRaw || typeof keysRaw !== "object" || Array.isArray(keysRaw)) {
    throw new WebPushError("Push subscription keys are required", 422);
  }
  const k = keysRaw as Record<string, unknown>;
  const p256dh = typeof k.p256dh === "string" ? normalizeBase64Url(k.p256dh) : "";
  const auth = typeof k.auth === "string" ? normalizeBase64Url(k.auth) : "";

  if (!isValidP256PublicKey(p256dh)) {
    throw new WebPushError("Invalid p256dh public key", 422);
  }
  if (!isValidAuthSecret(auth)) {
    throw new WebPushError("Invalid auth secret", 422);
  }

  return {
    endpoint: parsedEndpoint.toString(),
    keys: { p256dh, auth },
  };
}

/**
 * Signs an RFC 8292 VAPID ES256 JWT Authorization header for a push endpoint.
 */
export function buildVapidAuthHeader(
  endpoint: string,
  config: { publicKey: string; privateKey: string; subject: string },
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const pubBuf = Buffer.from(normalizeBase64Url(config.publicKey), "base64url");
  const privBuf = Buffer.from(normalizeBase64Url(config.privateKey), "base64url");
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04 || privBuf.length !== 32) {
    throw new WebPushError("Invalid VAPID key configuration", 500);
  }

  const privateKeyObj = crypto.createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: pubBuf.subarray(1, 33).toString("base64url"),
      y: pubBuf.subarray(33, 65).toString("base64url"),
      d: privBuf.toString("base64url"),
    },
    format: "jwk",
  });

  const aud = new URL(endpoint).origin;
  const headerB64 = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })).toString("base64url");
  const payloadB64 = Buffer.from(
    JSON.stringify({
      aud,
      exp: nowSec + 12 * 3600,
      sub: config.subject,
    }),
  ).toString("base64url");

  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto
    .sign("sha256", Buffer.from(signingInput), {
      key: privateKeyObj,
      dsaEncoding: "ieee-p1363",
    })
    .toString("base64url");

  return `vapid t=${signingInput}.${sig}, k=${normalizeBase64Url(config.publicKey)}`;
}

/**
 * Encrypts a push message payload using RFC 8291 (message encryption) and
 * RFC 8188 (aes128gcm content-coding) with an ephemeral P-256 keypair.
 */
export function encryptWebPushPayload(
  payloadBytes: Buffer,
  p256dhBase64Url: string,
  authBase64Url: string,
): Buffer {
  const uaPublic = Buffer.from(normalizeBase64Url(p256dhBase64Url), "base64url");
  const authSecret = Buffer.from(normalizeBase64Url(authBase64Url), "base64url");
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04 || authSecret.length !== 16) {
    throw new WebPushError("Invalid subscriber encryption keys", 422);
  }

  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = crypto.randomBytes(16);

  const sharedSecret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16),
  );
  const nonce = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12),
  );

  // Append RFC 8188 last-record delimiter (0x02)
  const plaintext = Buffer.concat([payloadBytes, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // RFC 8188 header: salt(16) || rs(uint32be = 4096) || idlen(uint8 = 65) || asPublic(65)
  const header = Buffer.alloc(86);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(65, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, ciphertext, authTag]);
}

/**
 * Encrypts and sends a Web Push notification to a single subscriber endpoint.
 */
export async function sendWebPushNotification(
  sub: PushSubscriptionInput,
  payload: PushPayload,
  opts?: {
    ttl?: number;
    urgency?: "very-low" | "low" | "normal" | "high";
    topic?: string;
  },
): Promise<PushSendResult> {
  const vapid = getVapidConfig();
  if (!vapid.configured || !vapid.publicKey || !vapid.privateKey) {
    throw new WebPushError("VAPID keys are not configured", 503);
  }

  validateBaseUrl(sub.endpoint);
  if (globalThis.fetch === NATIVE_FETCH) {
    await assertSafeResolvedHost(sub.endpoint);
  }

  const encryptedBody = encryptWebPushPayload(
    Buffer.from(JSON.stringify(payload), "utf8"),
    sub.keys.p256dh,
    sub.keys.auth,
  );

  const authHeader = buildVapidAuthHeader(sub.endpoint, {
    publicKey: vapid.publicKey,
    privateKey: vapid.privateKey,
    subject: vapid.subject,
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "Content-Encoding": "aes128gcm",
    "Content-Length": String(encryptedBody.length),
    TTL: String(opts?.ttl ?? 120),
    Urgency: opts?.urgency ?? "high",
    Authorization: authHeader,
  };
  if (opts?.topic) {
    headers.Topic = opts.topic;
  }

  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers,
      body: new Uint8Array(encryptedBody),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });

    if (res.ok) {
      return { ok: true, status: res.status, gone: false };
    }

    const gone = res.status === 404 || res.status === 410;
    return {
      ok: false,
      status: res.status,
      gone,
      error: `Push service responded with HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      gone: false,
      error: err instanceof Error ? err.message : "Push request failed",
    };
  }
}
