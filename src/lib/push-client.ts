import { api, type PushConfigResponse } from "@/lib/api-client";

const PUSH_HINT_KEY = "rationd.push-enabled-hint";
let memoryPushHint: boolean | null = null;

export function isPushSupported(): boolean {
  if (typeof window === "undefined") return false;
  return (
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export function getNotificationPermission(): NotificationPermission {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "default";
  }
  return Notification.permission;
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function bufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return window.btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function isPushAlertsEnabledHint(): boolean {
  if (memoryPushHint !== null) return memoryPushHint;
  if (typeof localStorage === "undefined") return false;
  try {
    const v = localStorage.getItem(PUSH_HINT_KEY) === "1";
    memoryPushHint = v;
    return v;
  } catch {
    return false;
  }
}

export function setPushAlertsEnabledHint(enabled: boolean): void {
  memoryPushHint = enabled;
  if (typeof localStorage === "undefined") return;
  try {
    if (enabled) localStorage.setItem(PUSH_HINT_KEY, "1");
    else localStorage.removeItem(PUSH_HINT_KEY);
  } catch {
    // ignore storage failures
  }
}

export async function getCurrentBrowserSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return null;
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

async function ensureServiceWorkerReady(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) {
    await navigator.serviceWorker.register("/sw.js");
  }
  return navigator.serviceWorker.ready;
}

export async function enablePushAlerts(
  cachedConfig?: PushConfigResponse | null,
): Promise<PushConfigResponse> {
  if (!isPushSupported()) {
    throw new Error("Push notifications are not supported in this browser");
  }

  let permission = Notification.permission;
  if (permission === "default") {
    permission = await Notification.requestPermission();
  }
  if (permission !== "granted") {
    throw new Error("Notification permission was denied");
  }

  const config =
    cachedConfig && cachedConfig.configured && cachedConfig.publicKey
      ? cachedConfig
      : await api.getPushConfig();
  if (!config.configured || !config.publicKey) {
    throw new Error("Web Push VAPID keys are not configured on the server");
  }

  const reg = await ensureServiceWorkerReady();
  let sub = await reg.pushManager.getSubscription();

  // Re-subscribe if server VAPID public key rotated
  if (sub) {
    const currentAppKey = bufferToBase64Url(sub.options?.applicationServerKey ?? null);
    if (currentAppKey && currentAppKey !== config.publicKey) {
      await sub.unsubscribe().catch(() => false);
      sub = null;
    }
  }

  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(config.publicKey),
    });
  }

  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh || bufferToBase64Url(sub.getKey("p256dh"));
  const auth = json.keys?.auth || bufferToBase64Url(sub.getKey("auth"));
  if (!sub.endpoint || !p256dh || !auth) {
    throw new Error("Browser returned an incomplete push subscription");
  }

  await api.subscribePush({
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
  });

  setPushAlertsEnabledHint(true);
  return await api.getPushConfig();
}

export async function disablePushAlerts(): Promise<PushConfigResponse> {
  const sub = await getCurrentBrowserSubscription();
  const endpoint = sub?.endpoint;
  if (sub) {
    await sub.unsubscribe().catch(() => false);
  }
  const res = await api.unsubscribePush(endpoint);
  setPushAlertsEnabledHint(res.remainingCount > 0);
  return await api.getPushConfig();
}
