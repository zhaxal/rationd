import type { UIMessage } from "ai";
import { db } from "@/database";
import { getMutatedFlagsForTools, type AiMutatedFlags } from "@/lib/ai-models";
import { generateId } from "@/lib/get-user";

export const ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;
export const PERSISTED_ATTACHMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const RUN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_ATTACHMENT_BYTES = 2_500_000;
export const MAX_RESOLVED_IMAGE_CHARS = 4_200_000;
export const STALE_RUNNING_MS = 90_000;
export const MAX_CHAT_HISTORY_MESSAGES = 50;

export const ALLOWED_ATTACHMENT_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export const ATTACHMENT_REF_RE = /^attachment:\/\/([a-zA-Z0-9_-]{8,64})$/;
export const RUN_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

export const activeRunControllers = new Map<string, AbortController>();

export class AiRunError extends Error {
  status: number;
  constructor(message: string, status = 422) {
    super(message);
    this.name = "AiRunError";
    this.status = status;
  }
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? new Date().toISOString());
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export type AiRunStatus = "running" | "completed" | "error" | "aborted";

export interface SerializedAiRun {
  id: string;
  status: AiRunStatus;
  currentDate: string | null;
  responseMessage: UIMessage | null;
  mutatedTools: string[];
  mutated: AiMutatedFlags;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

function serializeRunRow(row: {
  id: string;
  status: string;
  current_date: string | null;
  response_message_json: string | null;
  mutated_scopes_json: string;
  error_message: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}): SerializedAiRun {
  const mutatedTools = parseJsonSafe<string[]>(row.mutated_scopes_json, []);
  const responseMessage = parseJsonSafe<UIMessage | null>(row.response_message_json, null);
  const status: AiRunStatus =
    row.status === "completed" ||
    row.status === "error" ||
    row.status === "aborted"
      ? row.status
      : "running";

  return {
    id: row.id,
    status,
    currentDate: row.current_date ?? null,
    responseMessage,
    mutatedTools,
    mutated: getMutatedFlagsForTools(mutatedTools),
    error: row.error_message ?? null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export async function createAttachment(
  userId: string,
  params: {
    mediaType: string;
    dataBase64: string;
    filename?: string | null;
  },
): Promise<{
  id: string;
  mediaType: string;
  byteSize: number;
  createdAt: string;
  expiresAt: string;
}> {
  if (!ALLOWED_ATTACHMENT_MIME.has(params.mediaType)) {
    throw new AiRunError("Unsupported image mediaType", 422);
  }
  const cleanB64 = params.dataBase64.replace(/\s+/g, "");
  if (!cleanB64 || !/^[A-Za-z0-9+/=]+$/.test(cleanB64)) {
    throw new AiRunError("Invalid base64 image payload", 422);
  }

  const buf = Buffer.from(cleanB64, "base64");
  if (buf.byteLength === 0) {
    throw new AiRunError("Image attachment cannot be empty", 422);
  }
  if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new AiRunError("Image attachment exceeds 2.5 MB limit", 413);
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + ATTACHMENT_TTL_MS).toISOString();
  const id = generateId();
  const cleanName = params.filename ? params.filename.trim().slice(0, 120) : null;

  // Opportunistically prune expired attachments for this user
  await db
    .deleteFrom("ai_attachment")
    .where("user_id", "=", userId)
    .where("expires_at", "<=", nowIso)
    .execute()
    .catch(() => undefined);

  await db
    .insertInto("ai_attachment")
    .values({
      id,
      user_id: userId,
      media_type: params.mediaType,
      filename: cleanName,
      byte_size: buf.byteLength,
      data_base64: cleanB64,
      created_at: nowIso,
      expires_at: expiresIso,
    })
    .execute();

  return {
    id,
    mediaType: params.mediaType,
    byteSize: buf.byteLength,
    createdAt: nowIso,
    expiresAt: expiresIso,
  };
}

export async function deleteAttachment(userId: string, id: string): Promise<boolean> {
  const res = await db
    .deleteFrom("ai_attachment")
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return Number(res.numDeletedRows ?? 0) > 0;
}

export async function getAttachment(
  userId: string,
  id: string,
): Promise<{
  id: string;
  mediaType: string;
  filename: string | null;
  byteSize: number;
  dataBase64: string;
} | null> {
  const row = await db
    .selectFrom("ai_attachment")
    .select(["id", "media_type", "filename", "byte_size", "data_base64", "expires_at"])
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (!row || toIso(row.expires_at) <= new Date().toISOString()) {
    return null;
  }
  return {
    id: row.id,
    mediaType: row.media_type,
    filename: row.filename ?? null,
    byteSize: row.byte_size,
    dataBase64: row.data_base64,
  };
}

export function extractAttachmentIds(messages: UIMessage[]): string[] {
  const ids = new Set<string>();
  for (const m of messages) {
    for (const part of m.parts) {
      if (part.type === "file" && typeof part.url === "string") {
        const match = ATTACHMENT_REF_RE.exec(part.url);
        if (match) ids.add(match[1]);
      }
    }
  }
  return Array.from(ids);
}

export async function extendAttachmentTtl(
  userId: string,
  ids: string[],
  ttlMs = PERSISTED_ATTACHMENT_TTL_MS,
): Promise<void> {
  if (ids.length === 0) return;
  const expiresIso = new Date(Date.now() + ttlMs).toISOString();
  await db
    .updateTable("ai_attachment")
    .set({ expires_at: expiresIso })
    .where("user_id", "=", userId)
    .where("id", "in", ids)
    .execute();
}

export async function resolveAttachmentRefs(
  userId: string,
  messages: UIMessage[],
): Promise<UIMessage[]> {
  const refIds = new Set<string>();
  for (const m of messages) {
    for (const part of m.parts) {
      if (part.type === "file" && typeof part.url === "string") {
        const match = ATTACHMENT_REF_RE.exec(part.url);
        if (match) refIds.add(match[1]);
      }
    }
  }

  if (refIds.size === 0) {
    return messages;
  }

  const nowIso = new Date().toISOString();
  const rows = await db
    .selectFrom("ai_attachment")
    .select(["id", "media_type", "data_base64", "expires_at"])
    .where("user_id", "=", userId)
    .where("id", "in", Array.from(refIds))
    .execute();

  const byId = new Map<string, { mediaType: string; dataBase64: string }>();
  for (const row of rows) {
    if (toIso(row.expires_at) <= nowIso) continue;
    byId.set(row.id, {
      mediaType: row.media_type,
      dataBase64: row.data_base64,
    });
  }

  let totalChars = 0;
  const resolved: UIMessage[] = [];
  for (const msg of messages) {
    const newParts = msg.parts.map((part) => {
      if (part.type !== "file" || typeof part.url !== "string") {
        return part;
      }
      const match = ATTACHMENT_REF_RE.exec(part.url);
      if (!match) {
        totalChars += part.url.length;
        if (totalChars > MAX_RESOLVED_IMAGE_CHARS) {
          throw new AiRunError("Total image attachment size exceeds limit", 413);
        }
        return part;
      }
      const found = byId.get(match[1]);
      if (!found) {
        throw new AiRunError(
          "One or more staged image attachments expired or were not found. Re-attach the image and try again.",
          422,
        );
      }
      const dataUrl = `data:${found.mediaType};base64,${found.dataBase64}`;
      totalChars += dataUrl.length;
      if (totalChars > MAX_RESOLVED_IMAGE_CHARS) {
        throw new AiRunError("Total image attachment size exceeds limit", 413);
      }
      return {
        ...part,
        mediaType: found.mediaType,
        url: dataUrl,
      };
    });
    resolved.push({ ...msg, parts: newParts });
  }

  return resolved;
}

export async function startOrLookupRun(
  userId: string,
  params: {
    runId: string;
    currentDate?: string;
    messages: UIMessage[];
  },
): Promise<
  | { kind: "started"; runId: string }
  | { kind: "replay"; run: SerializedAiRun }
  | { kind: "in_progress"; run: SerializedAiRun }
  | { kind: "partial_conflict"; run: SerializedAiRun }
  | { kind: "conflict" }
> {
  const existing = await db
    .selectFrom("ai_chat_run")
    .selectAll()
    .where("id", "=", params.runId)
    .executeTakeFirst();

  const requestJson = JSON.stringify(params.messages);
  const now = new Date();
  const nowIso = now.toISOString();

  if (existing) {
    if (existing.user_id !== userId) {
      return { kind: "conflict" };
    }
    const serialized = serializeRunRow(existing);
    if (serialized.status === "completed") {
      return { kind: "replay", run: serialized };
    }
    if (serialized.status === "running") {
      const updatedMs = Date.parse(serialized.updatedAt);
      if (Number.isFinite(updatedMs) && now.getTime() - updatedMs < STALE_RUNNING_MS) {
        return { kind: "in_progress", run: serialized };
      }
    }
    if (serialized.mutatedTools.length > 0) {
      return { kind: "partial_conflict", run: serialized };
    }

    await db
      .updateTable("ai_chat_run")
      .set({
        status: "running",
        current_date: params.currentDate ?? null,
        request_messages_json: requestJson,
        response_message_json: null,
        mutated_scopes_json: "[]",
        error_message: null,
        updated_at: nowIso,
      })
      .where("id", "=", params.runId)
      .where("user_id", "=", userId)
      .execute();
    return { kind: "started", runId: params.runId };
  }

  // Lazy cleanup of expired runs for this user
  const cutoffIso = new Date(now.getTime() - RUN_TTL_MS).toISOString();
  await db
    .deleteFrom("ai_chat_run")
    .where("user_id", "=", userId)
    .where("updated_at", "<", cutoffIso)
    .execute()
    .catch(() => undefined);

  await db
    .insertInto("ai_chat_run")
    .values({
      id: params.runId,
      user_id: userId,
      status: "running",
      current_date: params.currentDate ?? null,
      request_messages_json: requestJson,
      response_message_json: null,
      mutated_scopes_json: "[]",
      error_message: null,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .execute();

  return { kind: "started", runId: params.runId };
}

export async function checkpointRun(
  userId: string,
  runId: string,
  params: {
    responseMessage: UIMessage;
    mutatedTools: Iterable<string>;
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  await db
    .updateTable("ai_chat_run")
    .set({
      response_message_json: JSON.stringify(params.responseMessage),
      mutated_scopes_json: JSON.stringify(Array.from(new Set(params.mutatedTools))),
      updated_at: nowIso,
    })
    .where("id", "=", runId)
    .where("user_id", "=", userId)
    .where("status", "=", "running")
    .execute();
}

export async function finishRun(
  userId: string,
  runId: string,
  params: {
    status: "completed" | "error" | "aborted";
    responseMessage?: UIMessage | null;
    mutatedTools: Iterable<string>;
    errorMessage?: string | null;
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  const patch: {
    status: string;
    mutated_scopes_json: string;
    updated_at: string;
    response_message_json?: string | null;
    error_message?: string | null;
  } = {
    status: params.status,
    mutated_scopes_json: JSON.stringify(Array.from(new Set(params.mutatedTools))),
    updated_at: nowIso,
    error_message: params.errorMessage ?? null,
  };
  if (params.responseMessage !== undefined) {
    patch.response_message_json = params.responseMessage
      ? JSON.stringify(params.responseMessage)
      : null;
  }

  await db
    .updateTable("ai_chat_run")
    .set(patch)
    .where("id", "=", runId)
    .where("user_id", "=", userId)
    .where("status", "!=", "aborted")
    .execute();
}

export async function cancelRun(userId: string, runId: string): Promise<boolean> {
  activeRunControllers.get(runId)?.abort();
  const nowIso = new Date().toISOString();
  const updated = await db
    .updateTable("ai_chat_run")
    .set({
      status: "aborted",
      error_message: "Stopped by user",
      updated_at: nowIso,
    })
    .where("id", "=", runId)
    .where("user_id", "=", userId)
    .where("status", "=", "running")
    .executeTakeFirst();

  if (Number(updated.numUpdatedRows ?? 0) > 0) {
    return true;
  }
  const existing = await db
    .selectFrom("ai_chat_run")
    .select("id")
    .where("id", "=", runId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return Boolean(existing);
}

export async function isRunAborted(userId: string, runId: string): Promise<boolean> {
  const row = await db
    .selectFrom("ai_chat_run")
    .select("status")
    .where("id", "=", runId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return row?.status === "aborted";
}

export async function reapStaleRunningRuns(userId: string): Promise<void> {
  const now = new Date();
  const staleCutoffIso = new Date(now.getTime() - STALE_RUNNING_MS).toISOString();
  await db
    .updateTable("ai_chat_run")
    .set({
      status: "error",
      error_message: "The AI request timed out on the server. Tap Retry to try again.",
      updated_at: now.toISOString(),
    })
    .where("user_id", "=", userId)
    .where("status", "=", "running")
    .where("updated_at", "<", staleCutoffIso)
    .execute();
}

export async function getRun(userId: string, runId: string): Promise<SerializedAiRun | null> {
  await reapStaleRunningRuns(userId);
  const row = await db
    .selectFrom("ai_chat_run")
    .selectAll()
    .where("id", "=", runId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (!row) return null;
  return serializeRunRow(row);
}

async function listRecentRunsRaw(userId: string, limit = 20): Promise<SerializedAiRun[]> {
  const rows = await db
    .selectFrom("ai_chat_run")
    .selectAll()
    .where("user_id", "=", userId)
    .orderBy("updated_at", "desc")
    .limit(limit)
    .execute();
  return rows.map(serializeRunRow);
}

export async function listRecentRuns(userId: string, limit = 20): Promise<SerializedAiRun[]> {
  await reapStaleRunningRuns(userId);
  return listRecentRunsRaw(userId, limit);
}

function parseStoredParts(raw: string): UIMessage["parts"] {
  const parsed = parseJsonSafe<unknown>(raw, []);
  return Array.isArray(parsed) ? (parsed as UIMessage["parts"]) : [];
}

export async function listChatMessages(
  userId: string,
  limit = MAX_CHAT_HISTORY_MESSAGES,
): Promise<UIMessage[]> {
  const rows = await db
    .selectFrom("ai_chat_message")
    .select(["id", "role", "parts_json"])
    .where("user_id", "=", userId)
    .orderBy("seq", "desc")
    .limit(limit)
    .execute();
  rows.reverse();
  return rows.map((row) => ({
    id: row.id,
    role: row.role === "assistant" ? "assistant" : "user",
    parts: parseStoredParts(row.parts_json),
  }));
}

export async function upsertChatMessage(
  userId: string,
  params: { message: UIMessage; runId?: string | null },
): Promise<void> {
  const existing = await db
    .selectFrom("ai_chat_message")
    .select(["id", "user_id"])
    .where("id", "=", params.message.id)
    .executeTakeFirst();

  if (existing && existing.user_id !== userId) {
    throw new AiRunError("Invalid message id", 409);
  }

  const nowIso = new Date().toISOString();
  const partsJson = JSON.stringify(params.message.parts);

  if (existing) {
    const patch: {
      parts_json: string;
      updated_at: string;
      run_id?: string | null;
    } = {
      parts_json: partsJson,
      updated_at: nowIso,
    };
    if (params.runId !== undefined) {
      patch.run_id = params.runId;
    }
    await db
      .updateTable("ai_chat_message")
      .set(patch)
      .where("id", "=", params.message.id)
      .where("user_id", "=", userId)
      .execute();
  } else {
    const last = await db
      .selectFrom("ai_chat_message")
      .select("seq")
      .where("user_id", "=", userId)
      .orderBy("seq", "desc")
      .limit(1)
      .executeTakeFirst();
    const nextSeq = (last?.seq ?? 0) + 1;
    await db
      .insertInto("ai_chat_message")
      .values({
        id: params.message.id,
        user_id: userId,
        role: params.message.role === "assistant" ? "assistant" : "user",
        parts_json: partsJson,
        run_id: params.runId ?? null,
        seq: nextSeq,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .execute();
  }

  await extendAttachmentTtl(userId, extractAttachmentIds([params.message]));
}

export async function deleteTrailingAssistantMessages(
  userId: string,
): Promise<UIMessage | null> {
  const lastUser = await db
    .selectFrom("ai_chat_message")
    .select(["id", "role", "parts_json", "seq"])
    .where("user_id", "=", userId)
    .where("role", "=", "user")
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();

  if (!lastUser) return null;

  await db
    .deleteFrom("ai_chat_message")
    .where("user_id", "=", userId)
    .where("seq", ">", lastUser.seq)
    .execute();

  return {
    id: lastUser.id,
    role: "user",
    parts: parseStoredParts(lastUser.parts_json),
  };
}

export async function clearChatHistory(userId: string): Promise<void> {
  const runningRuns = await db
    .selectFrom("ai_chat_run")
    .select("id")
    .where("user_id", "=", userId)
    .where("status", "=", "running")
    .execute();
  for (const r of runningRuns) {
    await cancelRun(userId, r.id);
  }

  const storedMessages = await db
    .selectFrom("ai_chat_message")
    .select(["id", "role", "parts_json"])
    .where("user_id", "=", userId)
    .execute();

  const attachmentIds = extractAttachmentIds(
    storedMessages.map((row) => ({
      id: row.id,
      role: row.role === "assistant" ? "assistant" : "user",
      parts: parseStoredParts(row.parts_json),
    })),
  );
  if (attachmentIds.length > 0) {
    await db
      .deleteFrom("ai_attachment")
      .where("user_id", "=", userId)
      .where("id", "in", attachmentIds)
      .execute();
  }

  await db.deleteFrom("ai_chat_message").where("user_id", "=", userId).execute();
  await db.deleteFrom("ai_chat_run").where("user_id", "=", userId).execute();
}

export function buildModelContextMessages(
  messages: UIMessage[],
  maxMessages = 20,
): UIMessage[] {
  let sliced = messages.slice(-maxMessages);
  while (sliced.length > 0 && sliced[0]?.role === "assistant") {
    sliced = sliced.slice(1);
  }
  return sliced.map((msg, idx, arr) => {
    if (idx === arr.length - 1) return msg;
    const withoutFiles = msg.parts.filter((p) => p.type !== "file");
    return {
      ...msg,
      parts:
        withoutFiles.length > 0
          ? withoutFiles
          : [{ type: "text", text: "[Attached image]" }],
    };
  });
}

export async function getChatState(userId: string): Promise<{
  messages: UIMessage[];
  activeRun: SerializedAiRun | null;
  latestRun: SerializedAiRun | null;
}> {
  await reapStaleRunningRuns(userId);
  const [messages, recentRuns] = await Promise.all([
    listChatMessages(userId, MAX_CHAT_HISTORY_MESSAGES),
    listRecentRunsRaw(userId, 5),
  ]);
  const activeRun = recentRuns.find((r) => r.status === "running") ?? null;
  const latestRun = recentRuns[0] ?? null;
  return { messages, activeRun, latestRun };
}
