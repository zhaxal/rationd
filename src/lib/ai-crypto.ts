import crypto from "node:crypto";
import { resolveAuthSecret } from "./auth";

const KEY_PREFIX = "v1";

function deriveEncryptionKey(): Buffer {
  return crypto
    .createHash("sha256")
    .update(`rationd:ai-key-v1:${resolveAuthSecret()}`)
    .digest();
}

export function encryptSecret(plaintext: string): string {
  const key = deriveEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${KEY_PREFIX}:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== KEY_PREFIX) {
    throw new Error("Invalid encrypted secret format");
  }
  const [, ivB64, tagB64, ctB64] = parts;
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const ciphertext = Buffer.from(ctB64, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid encrypted secret parameters");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", deriveEncryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function makeKeyHint(key: string): string {
  const trimmed = key.trim();
  return trimmed.length >= 4 ? `…${trimmed.slice(-4)}` : "••••";
}
