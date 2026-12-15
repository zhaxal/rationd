import crypto from "node:crypto";
import type { NextApiRequest, NextApiResponse } from "next";
import {
  createUIMessageStream,
  JsonToSseTransformStream,
  UI_MESSAGE_STREAM_HEADERS,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { db } from "@/database";
import { AiCryptoError, decryptSecret } from "@/lib/ai-crypto";
import {
  AiConfigError,
  AiProviderError,
  createAiChatStream,
  formatStreamError,
  isAiProvider,
} from "@/lib/ai-provider";
import {
  activeRunControllers,
  AiRunError,
  ALLOWED_ATTACHMENT_MIME,
  ATTACHMENT_REF_RE,
  buildModelContextMessages,
  checkpointRun,
  clearChatHistory,
  deleteTrailingAssistantMessages,
  finishRun,
  getChatState,
  isRunAborted,
  listChatMessages,
  MAX_RESOLVED_IMAGE_CHARS,
  resolveAttachmentRefs,
  RUN_ID_RE,
  startOrLookupRun,
  upsertChatMessage,
  type SerializedAiRun,
} from "@/lib/ai-runs";
import { checkSameOriginCsrf, getAuthUser, RateLimiter } from "@/lib/get-user";
import { isValidCalendarDate } from "@/lib/time";

export const config = {
  api: {
    bodyParser: {
      sizeLimit: "5mb",
    },
  },
};

const MAX_MESSAGES = 20;
const MAX_PARTS_PER_MESSAGE = 40;
const MAX_TEXT_LEN = 20_000;
const MAX_IMAGES_PER_MESSAGE = 4;
const KEEP_ALIVE_MS = 12_000;

const SSE_ANTI_BUFFER_HEADERS: Record<string, string> = {
  "Cache-Control": "private, no-cache, no-transform",
  "Content-Encoding": "none",
  "X-Accel-Buffering": "no",
};

const aiChatLimiter = new RateLimiter(30, 15 * 60 * 1000);

function validateDataImageUrl(url: string, mediaType: string): boolean {
  const prefix = `data:${mediaType};base64,`;
  if (!url.startsWith(prefix)) return false;
  const payload = url.slice(prefix.length);
  return payload.length > 0 && payload.length <= MAX_RESOLVED_IMAGE_CHARS;
}

function validateSingleUiMessage(
  rawMsg: unknown,
  opts?: { requireUserRole?: boolean; initialImageChars?: number },
):
  | { ok: true; message: UIMessage; totalImageChars: number }
  | { ok: false; status: number; error: string } {
  if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) {
    return { ok: false, status: 422, error: "Each message must be an object" };
  }
  const m = rawMsg as Record<string, unknown>;
  if (opts?.requireUserRole) {
    if (m.role !== "user") {
      return { ok: false, status: 422, error: "Submitted message role must be user" };
    }
  } else if (m.role !== "user" && m.role !== "assistant") {
    return { ok: false, status: 422, error: "Each message role must be user or assistant" };
  }
  if (!Array.isArray(m.parts)) {
    return { ok: false, status: 422, error: "Each message must have a parts array" };
  }
  if (m.parts.length > MAX_PARTS_PER_MESSAGE) {
    return {
      ok: false,
      status: 422,
      error: `Each message may contain at most ${MAX_PARTS_PER_MESSAGE} parts`,
    };
  }

  let textLen = 0;
  let imageCount = 0;
  let totalImageChars = opts?.initialImageChars ?? 0;

  for (const part of m.parts) {
    if (!part || typeof part !== "object" || Array.isArray(part)) {
      return { ok: false, status: 422, error: "Invalid message part" };
    }
    const p = part as Record<string, unknown>;
    if (p.type === "text") {
      if (typeof p.text !== "string") {
        return { ok: false, status: 422, error: "Text part must contain a string" };
      }
      textLen += p.text.length;
      if (textLen > MAX_TEXT_LEN) {
        return {
          ok: false,
          status: 422,
          error: `Each message text must be up to ${MAX_TEXT_LEN} characters`,
        };
      }
    } else if (p.type === "file") {
      imageCount += 1;
      if (imageCount > MAX_IMAGES_PER_MESSAGE) {
        return {
          ok: false,
          status: 422,
          error: `At most ${MAX_IMAGES_PER_MESSAGE} images per message`,
        };
      }
      if (typeof p.mediaType !== "string" || !ALLOWED_ATTACHMENT_MIME.has(p.mediaType)) {
        return { ok: false, status: 422, error: "Unsupported image mediaType" };
      }
      if (typeof p.url !== "string") {
        return { ok: false, status: 422, error: "Image attachment URL is required" };
      }
      const isAttachmentRef = ATTACHMENT_REF_RE.test(p.url);
      const isDataUrl = validateDataImageUrl(p.url, p.mediaType);
      if (!isAttachmentRef && !isDataUrl) {
        return {
          ok: false,
          status: 422,
          error: "Image attachment must be a staged attachment:// ref or base64 data URL matching mediaType",
        };
      }
      if (isDataUrl) {
        totalImageChars += p.url.length;
        if (totalImageChars > MAX_RESOLVED_IMAGE_CHARS) {
          return {
            ok: false,
            status: 413,
            error: "Total image attachment size exceeds limit",
          };
        }
      }
    }
  }

  const normalizedId =
    typeof m.id === "string" && m.id.trim().length > 0
      ? m.id.trim().slice(0, 128)
      : crypto.randomUUID();

  return {
    ok: true,
    totalImageChars,
    message: {
      ...(rawMsg as UIMessage),
      id: normalizedId,
      role: m.role === "assistant" ? "assistant" : "user",
      parts: m.parts as UIMessage["parts"],
    },
  };
}

function validateUiMessages(
  rawMessages: unknown,
): { ok: true; messages: UIMessage[] } | { ok: false; status: number; error: string } {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return {
      ok: false,
      status: 422,
      error: "messages must be a non-empty array",
    };
  }

  let sliced = rawMessages.slice(-MAX_MESSAGES);
  // Drop any leading assistant message after slicing (Anthropic rejects conversations not starting with user).
  while (
    sliced.length > 0 &&
    sliced[0] &&
    typeof sliced[0] === "object" &&
    (sliced[0] as { role?: unknown }).role === "assistant"
  ) {
    sliced = sliced.slice(1);
  }
  if (sliced.length === 0) {
    return { ok: false, status: 422, error: "messages must contain at least one user message" };
  }

  let totalImageChars = 0;
  const validated: UIMessage[] = [];

  for (const rawMsg of sliced) {
    const res = validateSingleUiMessage(rawMsg, { initialImageChars: totalImageChars });
    if (!res.ok) return res;
    totalImageChars = res.totalImageChars;
    validated.push(res.message);
  }

  return { ok: true, messages: validated };
}

function hasPersistableParts(msg: UIMessage | null | undefined): msg is UIMessage {
  return Boolean(msg && Array.isArray(msg.parts) && msg.parts.length > 0);
}

function buildReplayStream(run: SerializedAiRun) {
  const msg = run.responseMessage;
  const msgId = msg?.id || `run-${run.id}`;

  return createUIMessageStream({
    execute: async ({ writer }) => {
      writer.write({ type: "start", messageId: msgId });
      let textIdx = 0;

      for (const rawPart of msg?.parts ?? []) {
        const part = rawPart as Record<string, unknown>;
        const type = typeof part.type === "string" ? part.type : "";

        if (type === "step-start") {
          writer.write({ type: "start-step" });
          continue;
        }
        if (type === "text" && typeof part.text === "string" && part.text.length > 0) {
          const textId = `replay-text-${textIdx++}`;
          writer.write({ type: "text-start", id: textId });
          writer.write({ type: "text-delta", id: textId, delta: part.text });
          writer.write({ type: "text-end", id: textId });
          continue;
        }
        if (type === "dynamic-tool" || type.startsWith("tool-")) {
          const toolCallId =
            typeof part.toolCallId === "string" ? part.toolCallId : `call-${textIdx++}`;
          const toolName =
            typeof part.toolName === "string"
              ? part.toolName
              : type.startsWith("tool-")
                ? type.slice(5)
                : "tool";
          const isDynamic = type === "dynamic-tool";
          writer.write({
            type: "tool-input-available",
            toolCallId,
            toolName,
            input: part.input ?? {},
            ...(isDynamic ? { dynamic: true } : {}),
          });
          if (part.state === "output-error" && typeof part.errorText === "string") {
            writer.write({
              type: "tool-output-error",
              toolCallId,
              errorText: part.errorText,
              ...(isDynamic ? { dynamic: true } : {}),
            });
          } else if (part.output !== undefined) {
            writer.write({
              type: "tool-output-available",
              toolCallId,
              output: part.output,
              ...(isDynamic ? { dynamic: true } : {}),
            });
          }
        }
      }

      writer.write({ type: "finish", finishReason: "stop" });
    },
  });
}

async function pipeClientSseStream({
  response,
  stream,
  headers,
  keepAliveMs,
  drainTimeoutMs = 10_000,
}: {
  response: NextApiResponse;
  stream: ReadableStream<UIMessageChunk>;
  headers: Record<string, string>;
  keepAliveMs: number;
  drainTimeoutMs?: number;
}): Promise<void> {
  const mergedHeaders: Record<string, string> = {
    ...UI_MESSAGE_STREAM_HEADERS,
    ...headers,
  };
  for (const [k, v] of Object.entries(mergedHeaders)) {
    response.setHeader(k, v);
  }
  response.writeHead(200);

  const byteStream = stream
    .pipeThrough(new JsonToSseTransformStream())
    .pipeThrough(new TextEncoderStream());
  const reader = byteStream.getReader();

  let clientDisconnected = Boolean(response.destroyed || response.writableEnded);
  let onDrainWake: (() => void) | undefined;

  const handleClose = () => {
    if (response.writableFinished) return;
    clientDisconnected = true;
    onDrainWake?.();
    reader.cancel().catch(() => undefined);
  };

  response.once("close", handleClose);
  response.once("error", handleClose);
  if (clientDisconnected) {
    handleClose();
  }

  const keepAliveTimer =
    keepAliveMs > 0
      ? setInterval(() => {
          if (clientDisconnected || response.destroyed || response.writableEnded) {
            return;
          }
          try {
            response.write(": keep-alive\n\n");
            (response as { flush?: () => void }).flush?.();
          } catch {
            handleClose();
          }
        }, keepAliveMs)
      : null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || clientDisconnected || response.destroyed || response.writableEnded) {
        break;
      }

      let canContinue = true;
      try {
        canContinue = response.write(value);
        (response as { flush?: () => void }).flush?.();
      } catch {
        clientDisconnected = true;
        break;
      }

      if (clientDisconnected || response.destroyed || response.writableEnded) {
        break;
      }

      if (!canContinue) {
        const drained = await new Promise<boolean>((resolve) => {
          let settled = false;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            response.off("drain", onDrain);
            if (onDrainWake === wake) onDrainWake = undefined;
            resolve(ok);
          };
          const onDrain = () => finish(true);
          const wake = () => finish(false);
          const timer = setTimeout(() => finish(false), drainTimeoutMs);
          onDrainWake = wake;
          response.once("drain", onDrain);
        });
        if (!drained || clientDisconnected || response.destroyed || response.writableEnded) {
          clientDisconnected = true;
          break;
        }
      }
    }
  } finally {
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    response.off("close", handleClose);
    response.off("error", handleClose);
    if (clientDisconnected || response.destroyed) {
      await reader.cancel().catch(() => undefined);
    } else if (!response.writableEnded) {
      response.end();
    }
  }
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method === "GET") {
    try {
      const user = await getAuthUser(req, res);
      if (!user) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      const state = await getChatState(user.id);
      res.status(200).json(state);
      return;
    } catch (err) {
      console.error("Error in ai/chat GET handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  if (req.method === "DELETE") {
    if (!checkSameOriginCsrf(req, res)) return;
    try {
      const user = await getAuthUser(req, res);
      if (!user) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      await clearChatHistory(user.id);
      res.status(200).json({ ok: true });
      return;
    } catch (err) {
      console.error("Error in ai/chat DELETE handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", ["GET", "POST", "DELETE"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  if (!checkSameOriginCsrf(req, res)) return;

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const settings = await db
    .selectFrom("ai_settings")
    .selectAll()
    .where("user_id", "=", user.id)
    .executeTakeFirst();

  if (!settings || !isAiProvider(settings.provider)) {
    res.status(400).json({
      error: "AI provider not configured. Add your API key in Settings.",
    });
    return;
  }

  let runId = "";
  let finalized = false;
  const mutatedTools = new Set<string>();
  let latestResponseMessage: UIMessage | null = null;
  let apiKey = "";

  try {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "Invalid JSON body" });
      return;
    }
    const b = body as Record<string, unknown>;

    if (b.mode !== undefined && b.mode !== "send" && b.mode !== "regenerate") {
      res.status(422).json({ error: "mode must be 'send' or 'regenerate'" });
      return;
    }
    const mode = b.mode === "regenerate" ? "regenerate" : "send";

    let singleMessage: UIMessage | null = null;
    let legacyMessages: UIMessage[] | null = null;
    if (mode === "send") {
      if (b.message !== undefined) {
        const singleChecked = validateSingleUiMessage(b.message, { requireUserRole: true });
        if (!singleChecked.ok) {
          res.status(singleChecked.status).json({ error: singleChecked.error });
          return;
        }
        if (singleChecked.message.parts.length === 0) {
          res.status(422).json({ error: "message.parts must not be empty" });
          return;
        }
        singleMessage = singleChecked.message;
      } else {
        const checked = validateUiMessages(b.messages);
        if (!checked.ok) {
          res.status(checked.status).json({ error: checked.error });
          return;
        }
        legacyMessages = checked.messages;
      }
    }

    let currentDate: string | undefined;
    if (b.currentDate !== undefined) {
      if (
        typeof b.currentDate !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(b.currentDate) ||
        !isValidCalendarDate(b.currentDate)
      ) {
        res.status(422).json({ error: "currentDate must be a valid YYYY-MM-DD calendar date" });
        return;
      }
      currentDate = b.currentDate;
    }

    if (b.runId !== undefined) {
      if (typeof b.runId !== "string" || !RUN_ID_RE.test(b.runId)) {
        res.status(422).json({ error: "Invalid runId format" });
        return;
      }
      runId = b.runId;
    } else {
      runId = crypto.randomUUID();
    }

    const lookupMessages =
      mode === "regenerate"
        ? []
        : singleMessage
          ? [singleMessage]
          : (legacyMessages ?? []);

    const runLookup = await startOrLookupRun(user.id, {
      runId,
      currentDate,
      messages: lookupMessages,
    });

    if (runLookup.kind === "replay") {
      await pipeClientSseStream({
        response: res,
        stream: buildReplayStream(runLookup.run),
        keepAliveMs: KEEP_ALIVE_MS,
        headers: {
          ...SSE_ANTI_BUFFER_HEADERS,
          "X-AI-Run-Id": runId,
          "X-AI-Run-Status": "completed",
        },
      }).catch(() => undefined);
      return;
    }

    if (runLookup.kind === "in_progress") {
      res.status(409).json({
        error: "This AI request is already running.",
        runId,
        status: "running",
      });
      return;
    }

    if (runLookup.kind === "partial_conflict") {
      res.status(409).json({
        error: "This AI request already saved changes before failing.",
        runId,
        status: runLookup.run.status,
        mutated: runLookup.run.mutated,
        responseMessage: runLookup.run.responseMessage,
      });
      return;
    }

    if (runLookup.kind === "conflict") {
      res.status(409).json({ error: "Invalid runId" });
      return;
    }

    let canonicalMessages: UIMessage[];
    if (mode === "regenerate") {
      const lastUser = await deleteTrailingAssistantMessages(user.id);
      if (!lastUser) {
        await finishRun(user.id, runId, {
          status: "error",
          mutatedTools,
          errorMessage: "No user message to retry",
        }).catch(() => undefined);
        finalized = true;
        res.status(400).json({ error: "No user message to retry" });
        return;
      }
      canonicalMessages = await listChatMessages(user.id, MAX_MESSAGES);
    } else if (singleMessage) {
      await upsertChatMessage(user.id, { message: singleMessage, runId });
      canonicalMessages = await listChatMessages(user.id, MAX_MESSAGES);
    } else {
      const incoming = legacyMessages ?? [];
      const existingHistory = await listChatMessages(user.id, MAX_MESSAGES);
      if (existingHistory.length === 0) {
        const lastUserIdx = incoming.reduce(
          (acc, m, idx) => (m.role === "user" ? idx : acc),
          -1,
        );
        for (let i = 0; i < incoming.length; i++) {
          await upsertChatMessage(user.id, {
            message: incoming[i],
            runId: i === lastUserIdx ? runId : null,
          });
        }
      } else {
        const lastUser = [...incoming].reverse().find((m) => m.role === "user");
        if (lastUser) {
          await upsertChatMessage(user.id, { message: lastUser, runId });
        }
      }
      canonicalMessages = await listChatMessages(user.id, MAX_MESSAGES);
    }

    // Consume rate-limit quota only for new active executions after validation + replay checks.
    const gate = aiChatLimiter.hit(user.id);
    if (!gate.allowed) {
      await finishRun(user.id, runId, {
        status: "error",
        mutatedTools,
        errorMessage: "Too many AI requests — please try again shortly",
      }).catch(() => undefined);
      finalized = true;
      res.setHeader("Retry-After", String(gate.retryAfterSec));
      res.status(429).json({ error: "Too many AI requests — please try again shortly" });
      return;
    }

    const modelInput = buildModelContextMessages(canonicalMessages, MAX_MESSAGES);
    const resolvedMessages = await resolveAttachmentRefs(user.id, modelInput);
    apiKey = decryptSecret(settings.api_key_enc);

    // IMPORTANT: Never abort on req/res socket close — mobile PWAs suspend connections on backgrounding.
    // Execution only aborts via explicit user cancel (DELETE /api/ai/runs/[id]) or timeout.
    const abortController = new AbortController();
    activeRunControllers.set(runId, abortController);

    const uiStream = await createAiChatStream({
      user: {
        id: user.id,
        timezone: user.timezone,
        weightUnit: user.weight_unit,
      },
      config: {
        provider: settings.provider,
        model: settings.model,
        baseUrl: settings.base_url,
        apiKey,
      },
      messages: resolvedMessages,
      currentDate,
      abortSignal: abortController.signal,
      originalMessages: canonicalMessages,
      generateMessageId: () => `run-${runId}`,
      onBeforeToolExecute: async () => {
        if (abortController.signal.aborted || (await isRunAborted(user.id, runId))) {
          abortController.abort();
          throw new Error("Stopped by user");
        }
      },
      onToolSucceeded: (toolName) => {
        mutatedTools.add(toolName);
      },
      onStepEnd: async ({ responseMessage }) => {
        latestResponseMessage = responseMessage;
        await checkpointRun(user.id, runId, {
          responseMessage,
          mutatedTools,
        }).catch((err) => {
          console.error("Failed to checkpoint AI run:", err);
        });
        if (hasPersistableParts(responseMessage)) {
          await upsertChatMessage(user.id, {
            message: responseMessage,
            runId,
          }).catch((err) => {
            console.error("Failed to persist checkpointed AI chat message:", err);
          });
        }
      },
      onEnd: async ({ responseMessage, isAborted, outcome }) => {
        latestResponseMessage = responseMessage;
        const status =
          isAborted || outcome.status === "aborted"
            ? "aborted"
            : outcome.status === "failed"
              ? "error"
              : "completed";
        const errorMessage =
          outcome.status === "failed"
            ? formatStreamError(outcome.error, apiKey)
            : isAborted || outcome.status === "aborted"
              ? "Stopped by user"
              : null;
        await finishRun(user.id, runId, {
          status,
          responseMessage,
          mutatedTools,
          errorMessage,
        }).catch((err) => {
          console.error("Failed to finalize AI run:", err);
        });
        if (hasPersistableParts(responseMessage)) {
          await upsertChatMessage(user.id, {
            message: responseMessage,
            runId,
          }).catch((err) => {
            console.error("Failed to persist finalized AI chat message:", err);
          });
        }
        finalized = true;
      },
    });

    const [clientBranch, durableBranch] = uiStream.tee();

    const durablePromise = (async () => {
      const reader = durableBranch.getReader();
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch (streamErr) {
        if (!finalized) {
          await finishRun(user.id, runId, {
            status: abortController.signal.aborted ? "aborted" : "error",
            responseMessage: latestResponseMessage,
            mutatedTools,
            errorMessage: abortController.signal.aborted
              ? "Stopped by user"
              : formatStreamError(streamErr, apiKey),
          }).catch(() => undefined);
          if (hasPersistableParts(latestResponseMessage)) {
            await upsertChatMessage(user.id, {
              message: latestResponseMessage,
              runId,
            }).catch(() => undefined);
          }
          finalized = true;
        }
      } finally {
        reader.releaseLock();
      }
    })();

    const pipePromise = pipeClientSseStream({
      response: res,
      stream: clientBranch,
      keepAliveMs: KEEP_ALIVE_MS,
      headers: {
        ...SSE_ANTI_BUFFER_HEADERS,
        "X-AI-Run-Id": runId,
      },
    }).catch(() => {
      // Client disconnected / PWA suspended: ignore socket write/cancel errors while durableBranch finishes.
    });

    await Promise.allSettled([pipePromise, durablePromise]);
    return;
  } catch (err) {
    if (runId && !finalized) {
      const msg =
        err instanceof AiConfigError ||
        err instanceof AiProviderError ||
        err instanceof AiCryptoError ||
        err instanceof AiRunError
          ? err.message
          : formatStreamError(err, apiKey);
      await finishRun(user.id, runId, {
        status: "error",
        responseMessage: latestResponseMessage,
        mutatedTools,
        errorMessage: msg,
      }).catch(() => undefined);
      if (hasPersistableParts(latestResponseMessage)) {
        await upsertChatMessage(user.id, {
          message: latestResponseMessage,
          runId,
        }).catch(() => undefined);
      }
    }

    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (
      err instanceof AiConfigError ||
      err instanceof AiProviderError ||
      err instanceof AiCryptoError ||
      err instanceof AiRunError
    ) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("Error in ai/chat handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
    return;
  } finally {
    if (runId) {
      activeRunControllers.delete(runId);
    }
  }
}
