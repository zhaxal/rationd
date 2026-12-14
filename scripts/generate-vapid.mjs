import crypto from "node:crypto";

const ecdh = crypto.createECDH("prime256v1");
ecdh.generateKeys();
const publicKey = ecdh.getPublicKey().toString("base64url");
const rawPrivate = ecdh.getPrivateKey();
const privatePadded = Buffer.alloc(32);
rawPrivate.copy(privatePadded, Math.max(0, 32 - rawPrivate.length));
const privateKey = privatePadded.toString("base64url");
const dispatchSecret = crypto.randomBytes(32).toString("hex");

console.log("# Paste into .env or configure via aws amplifygen3 var set:");
console.log(`VAPID_PUBLIC_KEY="${publicKey}"`);
console.log(`VAPID_PRIVATE_KEY="${privateKey}"`);
console.log('VAPID_SUBJECT="mailto:noreply@rationd.app"');
console.log(`PUSH_DISPATCH_SECRET="${dispatchSecret}"`);
