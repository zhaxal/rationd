import crypto from "node:crypto";
import { db } from "@/database";
import { generateId } from "@/lib/get-user";
import {
  getVapidConfig,
  sendWebPushNotification,
  WebPushError,
  type PushSubscriptionInput,
} from "@/lib/web-push";

export type PushDeliveryMode = "aws" | "qstash" | "local" | "external";

const localTimers = new Map<string, ReturnType<typeof setTimeout>>();
let localRecoveryStarted = false;

export function getDeliveryMode(): PushDeliveryMode {
  if (process.env.PUSH_SCHEDULER_URL?.trim() && process.env.PUSH_DISPATCH_SECRET?.trim()) {
    return "aws";
  }
  if (process.env.QSTASH_TOKEN?.trim() && process.env.PUSH_DISPATCH_SECRET?.trim()) {
    return "qstash";
  }
  if (!process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return "local";
  }
  return "external";
}

function clearLocalTimer(userId: string): void {
  const existing = localTimers.get(userId);
  if (existing) {
    clearTimeout(existing);
    localTimers.delete(userId);
  }
}

function armLocalTimer(userId: string, timerId: string, fireAtMs: number): void {
  if (process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NODE_ENV === "test") {
    return;
  }
  clearLocalTimer(userId);
  const delayMs = Math.max(0, Math.min(fireAtMs - Date.now(), 2 * 60 * 60 * 1000));
  const handle = setTimeout(() => {
    localTimers.delete(userId);
    void dispatchDueRestTimers({ userId, timerId }).catch((err) => {
      console.error("[push-dispatch] local timer dispatch error:", err);
    });
  }, delayMs);
  handle.unref?.();
  localTimers.set(userId, handle);
}

/**
 * On long-lived Node/Docker runtimes, recovers any still-scheduled timers
 * across restarts (dispatches recently elapsed ones and re-arms future ones).
 */
export function ensureLocalBootRecovery(): void {
  if (
    localRecoveryStarted ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.NODE_ENV === "test"
  ) {
    return;
  }
  localRecoveryStarted = true;

  void (async () => {
    try {
      const cutoffFuture = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      const stalePastCutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      const rows = await db
        .selectFrom("rest_timer_schedule")
        .select(["user_id", "timer_id", "fire_at"])
        .where("status", "=", "scheduled")
        .where("fire_at", ">=", stalePastCutoff)
        .where("fire_at", "<=", cutoffFuture)
        .limit(100)
        .execute();

      for (const row of rows) {
        const rawFireAt: unknown = row.fire_at;
        const fireAtMs =
          rawFireAt instanceof Date ? rawFireAt.getTime() : Date.parse(String(rawFireAt));
        if (!Number.isFinite(fireAtMs)) continue;
        if (fireAtMs <= Date.now()) {
          void dispatchDueRestTimers({ userId: row.user_id, timerId: row.timer_id }).catch(
            () => undefined,
          );
        } else {
          armLocalTimer(row.user_id, row.timer_id, fireAtMs);
        }
      }
    } catch {
      // Tables may not be migrated yet during first-run scripts
    }
  })();
}

async function scheduleQstashDispatch(
  publicOrigin: string,
  userId: string,
  timerId: string,
  delaySec: number,
): Promise<string | null> {
  const token = process.env.QSTASH_TOKEN?.trim();
  const dispatchSecret = process.env.PUSH_DISPATCH_SECRET?.trim();
  if (!token || !dispatchSecret || !publicOrigin) return null;

  const destination = `${publicOrigin.replace(/\/+$/, "")}/api/push/dispatch`;
  const clampedDelay = Math.max(1, Math.min(Math.round(delaySec), 2 * 60 * 60));

  try {
    const res = await fetch(`https://qstash.upstash.io/v2/publish/${destination}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Upstash-Delay": `${clampedDelay}s`,
        "Upstash-Forward-Authorization": `Bearer ${dispatchSecret}`,
      },
      body: JSON.stringify({ userId, timerId }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { messageId?: string };
    return typeof data.messageId === "string" ? data.messageId : null;
  } catch {
    return null;
  }
}

async function cancelQstashDispatch(messageId: string): Promise<void> {
  const token = process.env.QSTASH_TOKEN?.trim();
  if (!token || !messageId) return;
  try {
    await fetch(`https://qstash.upstash.io/v2/messages/${encodeURIComponent(messageId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(4_000),
    });
  } catch {
    // Best-effort cancellation; DB status claim still prevents duplicate push
  }
}

async function callAwsScheduler(body: {
  action: "schedule" | "cancel";
  userId: string;
  timerId?: string;
  fireAt?: string;
}): Promise<void> {
  const url = process.env.PUSH_SCHEDULER_URL?.trim();
  const secret = process.env.PUSH_DISPATCH_SECRET?.trim();
  if (!url || !secret) return;

  try {
    await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // Non-fatal; DB schedule row still exists for reconciliation
  }
}

export async function getUserPushSubscriptionStatus(userId: string): Promise<{
  subscribed: boolean;
  subscriptionCount: number;
}> {
  const rows = await db
    .selectFrom("push_subscription")
    .select("id")
    .where("user_id", "=", userId)
    .execute();
  return {
    subscribed: rows.length > 0,
    subscriptionCount: rows.length,
  };
}

export async function upsertPushSubscription(
  userId: string,
  sub: PushSubscriptionInput,
  userAgent?: string | null,
): Promise<string> {
  const nowIso = new Date().toISOString();
  const newId = generateId();
  const cleanUa = userAgent ? userAgent.slice(0, 300) : null;

  const saved = await db
    .insertInto("push_subscription")
    .values({
      id: newId,
      user_id: userId,
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      user_agent: cleanUa,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .onConflict((oc) =>
      oc.columns(["user_id", "endpoint"]).doUpdateSet({
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
        user_agent: cleanUa,
        updated_at: nowIso,
      }),
    )
    .returning("id")
    .executeTakeFirstOrThrow();

  return saved.id;
}

export async function removePushSubscriptions(
  userId: string,
  endpoint?: string,
): Promise<{ deletedCount: number; remainingCount: number }> {
  let delQuery = db.deleteFrom("push_subscription").where("user_id", "=", userId);
  if (endpoint) {
    delQuery = delQuery.where("endpoint", "=", endpoint);
  }
  const delRes = await delQuery.executeTakeFirst();
  const deletedCount = Number(delRes.numDeletedRows ?? 0);
  const { subscriptionCount } = await getUserPushSubscriptionStatus(userId);
  if (subscriptionCount === 0) {
    await cancelRestTimerPush(userId);
  }
  return { deletedCount, remainingCount: subscriptionCount };
}

export async function scheduleRestTimerPush(
  userId: string,
  params: {
    timerId: string;
    fireAt: Date;
    totalSeconds: number;
    publicOrigin?: string;
  },
): Promise<{ scheduled: boolean; deliveryMode: PushDeliveryMode }> {
  const deliveryMode = getDeliveryMode();
  const vapid = getVapidConfig();
  if (!vapid.configured) {
    return { scheduled: false, deliveryMode };
  }

  const { subscribed } = await getUserPushSubscriptionStatus(userId);
  if (!subscribed) {
    return { scheduled: false, deliveryMode };
  }

  const prior = await db
    .selectFrom("rest_timer_schedule")
    .select(["external_job_id", "status"])
    .where("user_id", "=", userId)
    .executeTakeFirst();

  if (prior?.status === "scheduled" && prior.external_job_id) {
    void cancelQstashDispatch(prior.external_job_id);
  }

  const fireAtIso = params.fireAt.toISOString();
  const nowIso = new Date().toISOString();

  await db
    .insertInto("rest_timer_schedule")
    .values({
      user_id: userId,
      timer_id: params.timerId,
      fire_at: fireAtIso,
      total_seconds: params.totalSeconds,
      status: "scheduled",
      external_job_id: null,
      updated_at: nowIso,
    })
    .onConflict((oc) =>
      oc.column("user_id").doUpdateSet({
        timer_id: params.timerId,
        fire_at: fireAtIso,
        total_seconds: params.totalSeconds,
        status: "scheduled",
        external_job_id: null,
        updated_at: nowIso,
      }),
    )
    .execute();

  armLocalTimer(userId, params.timerId, params.fireAt.getTime());

  if (deliveryMode === "aws") {
    await callAwsScheduler({
      action: "schedule",
      userId,
      timerId: params.timerId,
      fireAt: fireAtIso,
    });
  } else if (deliveryMode === "qstash" && params.publicOrigin) {
    const delaySec = Math.ceil((params.fireAt.getTime() - Date.now()) / 1000);
    const jobId = await scheduleQstashDispatch(
      params.publicOrigin,
      userId,
      params.timerId,
      delaySec,
    );
    if (jobId) {
      await db
        .updateTable("rest_timer_schedule")
        .set({ external_job_id: jobId, updated_at: new Date().toISOString() })
        .where("user_id", "=", userId)
        .where("timer_id", "=", params.timerId)
        .where("status", "=", "scheduled")
        .execute();
    }
  }

  return { scheduled: true, deliveryMode };
}

export async function cancelRestTimerPush(userId: string): Promise<void> {
  clearLocalTimer(userId);

  const prior = await db
    .selectFrom("rest_timer_schedule")
    .select(["external_job_id", "status"])
    .where("user_id", "=", userId)
    .executeTakeFirst();

  if (!prior || prior.status !== "scheduled") return;

  await db
    .updateTable("rest_timer_schedule")
    .set({ status: "cancelled", updated_at: new Date().toISOString() })
    .where("user_id", "=", userId)
    .where("status", "=", "scheduled")
    .execute();

  if (prior.external_job_id) {
    void cancelQstashDispatch(prior.external_job_id);
  }
  if (getDeliveryMode() === "aws") {
    void callAwsScheduler({ action: "cancel", userId });
  }
}

export async function dispatchDueRestTimers(filter?: {
  userId?: string;
  timerId?: string;
  now?: Date;
}): Promise<{ dispatched: number; delivered: number; pruned: number }> {
  const vapid = getVapidConfig();
  if (!vapid.configured) {
    return { dispatched: 0, delivered: 0, pruned: 0 };
  }

  const now = filter?.now ?? new Date();
  const nowIso = now.toISOString();
  const horizonIso = new Date(now.getTime() + 2000).toISOString();

  let query = db
    .selectFrom("rest_timer_schedule")
    .select(["user_id", "timer_id", "total_seconds"])
    .where("status", "=", "scheduled")
    .where("fire_at", "<=", horizonIso)
    .limit(50);

  if (filter?.userId) {
    query = query.where("user_id", "=", filter.userId);
  }
  if (filter?.timerId) {
    query = query.where("timer_id", "=", filter.timerId);
  }

  const candidates = await query.execute();
  let dispatched = 0;
  let delivered = 0;
  let pruned = 0;

  for (const row of candidates) {
    const claimed = await db
      .updateTable("rest_timer_schedule")
      .set({ status: "sent", updated_at: nowIso })
      .where("user_id", "=", row.user_id)
      .where("timer_id", "=", row.timer_id)
      .where("status", "=", "scheduled")
      .returning(["user_id", "timer_id", "total_seconds"])
      .executeTakeFirst();

    if (!claimed) continue;
    dispatched += 1;
    clearLocalTimer(claimed.user_id);

    const subs = await db
      .selectFrom("push_subscription")
      .select(["id", "endpoint", "p256dh", "auth"])
      .where("user_id", "=", claimed.user_id)
      .execute();

    for (const sub of subs) {
      try {
        const res = await sendWebPushNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          {
            title: "Rest complete",
            body: "Time for your next set.",
            tag: "rationd-rest-timer",
            url: "/?tab=workout",
            timerId: claimed.timer_id,
          },
          {
            ttl: 120,
            urgency: "high",
            topic: "rationd-rest-timer",
          },
        );
        if (res.ok) {
          delivered += 1;
        } else if (res.gone) {
          await db
            .deleteFrom("push_subscription")
            .where("id", "=", sub.id)
            .where("user_id", "=", claimed.user_id)
            .execute();
          pruned += 1;
        }
      } catch {
        // Isolate per-subscription failure
      }
    }
  }

  return { dispatched, delivered, pruned };
}

export async function sendTestPushToUser(
  userId: string,
): Promise<{ delivered: number; failed: number; pruned: number }> {
  const subs = await db
    .selectFrom("push_subscription")
    .select(["id", "endpoint", "p256dh", "auth"])
    .where("user_id", "=", userId)
    .execute();

  if (subs.length === 0) {
    throw new WebPushError("No push subscription registered for this device", 404);
  }

  let delivered = 0;
  let failed = 0;
  let pruned = 0;

  for (const sub of subs) {
    const res = await sendWebPushNotification(
      {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth },
      },
      {
        title: "rationd — Test alert",
        body: "Lock-screen rest timer alerts are active.",
        tag: "rationd-push-test",
        url: "/?tab=settings",
      },
      {
        ttl: 60,
        urgency: "high",
        topic: "rationd-push-test",
      },
    );
    if (res.ok) {
      delivered += 1;
    } else if (res.gone) {
      await db
        .deleteFrom("push_subscription")
        .where("id", "=", sub.id)
        .where("user_id", "=", userId)
        .execute();
      pruned += 1;
    } else {
      failed += 1;
    }
  }

  return { delivered, failed, pruned };
}

export function verifyPushDispatchSecret(
  authHeader: string | undefined,
): "ok" | "unconfigured" | "unauthorized" {
  const secret = process.env.PUSH_DISPATCH_SECRET?.trim() || "";
  if (!secret) return "unconfigured";
  if (!authHeader || !authHeader.startsWith("Bearer ")) return "unauthorized";

  const candidate = authHeader.slice(7).trim();
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(secret, "utf8");
  if (a.length !== b.length) return "unauthorized";
  return crypto.timingSafeEqual(a, b) ? "ok" : "unauthorized";
}
