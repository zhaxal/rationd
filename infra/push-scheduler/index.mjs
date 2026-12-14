import crypto from "node:crypto";
import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  SchedulerClient,
  UpdateScheduleCommand,
} from "@aws-sdk/client-scheduler";

const scheduler = new SchedulerClient({});

function scheduleNameForUser(userId) {
  const hash = crypto.createHash("sha256").update(String(userId)).digest("hex").slice(0, 32);
  return `rationd-${hash}`;
}

function toAtExpression(isoStr) {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) {
    throw new Error("Invalid fireAt timestamp");
  }
  const iso = d.toISOString().slice(0, 19);
  return `at(${iso})`;
}

function isAuthorized(authHeader, expectedSecret) {
  if (!expectedSecret || typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const actual = Buffer.from(authHeader.slice(7).trim(), "utf8");
  const expected = Buffer.from(expectedSecret, "utf8");
  if (actual.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export const handler = async (event) => {
  const secret = process.env.PUSH_DISPATCH_SECRET?.trim() || "";
  const dispatchUrl =
    process.env.DISPATCH_URL?.trim() || "https://diet.zhakhangir.site/api/push/dispatch";
  const groupName = process.env.SCHEDULE_GROUP?.trim() || "rationd-timers";
  const schedulerRoleArn = process.env.SCHEDULER_ROLE_ARN?.trim() || "";
  const selfFunctionArn = process.env.SELF_FUNCTION_ARN?.trim() || "";

  // 1. Direct EventBridge Scheduler invocation at timer fire time
  if (event && event.source === "rationd.scheduler" && event.action === "dispatch") {
    if (!secret) {
      throw new Error("PUSH_DISPATCH_SECRET is not configured");
    }
    const res = await fetch(dispatchUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userId: typeof event.userId === "string" ? event.userId : undefined,
        timerId: typeof event.timerId === "string" ? event.timerId : undefined,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Dispatch HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return { ok: true, status: res.status };
  }

  // 2. Lambda Function URL HTTP invocation from rationd server
  const method = event?.requestContext?.http?.method;
  if (method !== "POST") {
    return jsonResponse(405, { error: "Method Not Allowed" });
  }

  const authHeader = event?.headers?.authorization ?? event?.headers?.Authorization;
  if (!isAuthorized(authHeader, secret)) {
    return jsonResponse(401, { error: "Unauthorized" });
  }

  let body;
  try {
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body || "", "base64").toString("utf8")
      : event.body || "";
    body = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Invalid payload" });
  }

  const userId = typeof body.userId === "string" ? body.userId.trim() : "";
  if (!userId || userId.length > 128) {
    return jsonResponse(400, { error: "userId is required" });
  }

  const name = scheduleNameForUser(userId);

  if (body.action === "cancel") {
    try {
      await scheduler.send(
        new DeleteScheduleCommand({
          Name: name,
          GroupName: groupName,
        }),
      );
    } catch (err) {
      if (err?.name !== "ResourceNotFoundException") {
        throw err;
      }
    }
    return jsonResponse(200, { ok: true });
  }

  if (body.action === "schedule") {
    const timerId = typeof body.timerId === "string" ? body.timerId.trim() : "";
    if (!timerId || timerId.length > 128) {
      return jsonResponse(400, { error: "timerId is required" });
    }

    const fireMs = typeof body.fireAt === "string" ? Date.parse(body.fireAt) : NaN;
    const nowMs = Date.now();
    if (!Number.isFinite(fireMs) || fireMs < nowMs - 5_000 || fireMs > nowMs + 2 * 3600_000) {
      return jsonResponse(400, { error: "fireAt out of range" });
    }

    const clampedIso = new Date(Math.max(fireMs, nowMs + 1000)).toISOString();
    const scheduleInput = {
      Name: name,
      GroupName: groupName,
      ScheduleExpression: toAtExpression(clampedIso),
      ScheduleExpressionTimezone: "UTC",
      FlexibleTimeWindow: { Mode: "OFF" },
      ActionAfterCompletion: "DELETE",
      Target: {
        Arn: selfFunctionArn,
        RoleArn: schedulerRoleArn,
        Input: JSON.stringify({
          source: "rationd.scheduler",
          action: "dispatch",
          userId,
          timerId,
        }),
        RetryPolicy: {
          MaximumRetryAttempts: 2,
          MaximumEventAgeInSeconds: 120,
        },
      },
    };

    try {
      await scheduler.send(new CreateScheduleCommand(scheduleInput));
    } catch (err) {
      if (err?.name === "ConflictException") {
        await scheduler.send(new UpdateScheduleCommand(scheduleInput));
      } else {
        throw err;
      }
    }

    return jsonResponse(200, { ok: true, scheduleName: name });
  }

  return jsonResponse(400, { error: "Unsupported action" });
};
