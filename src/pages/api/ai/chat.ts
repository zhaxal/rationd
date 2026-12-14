import type { NextApiRequest, NextApiResponse } from "next";
import { pipeUIMessageStreamToResponse, type UIMessage } from "ai";
import { db } from "@/database";
import { decryptSecret } from "@/lib/ai-crypto";
import {
  AiConfigError,
  AiProviderError,
  createAiChatStream,
  isAiProvider,
} from "@/lib/ai-provider";
import { getAuthUser, RateLimiter } from "@/lib/get-user";
import { isValidCalendarDate } from "@/lib/time";

export const config = {
  api: {
    bodyParser: {
      sizeLimit: "8mb",
    },
  },
};

const ALLOWED_IMAGE_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const MAX_MESSAGES = 20;
const MAX_TEXT_LEN = 20_000;
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_TOTAL_IMAGE_CHARS = 6_000_000;

const aiChatLimiter = new RateLimiter(30, 15 * 60 * 1000);

function validateUiMessages(rawMessages: unknown): { ok: true; messages: UIMessage[] } | { ok: false; status: number; error: string } {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return {
      ok: false,
      status: 422,
      error: `messages must be a non-empty array`,
    };
  }

  // Keep only the last MAX_MESSAGES turns to stay within context/payload bounds
  const sliced = rawMessages.slice(-MAX_MESSAGES);
  let totalImageChars = 0;
  const validated: UIMessage[] = [];

  for (const rawMsg of sliced) {
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) {
      return { ok: false, status: 422, error: "Each message must be an object" };
    }
    const m = rawMsg as Record<string, unknown>;
    if (m.role !== "user" && m.role !== "assistant") {
      return { ok: false, status: 422, error: "Each message role must be user or assistant" };
    }
    if (!Array.isArray(m.parts)) {
      return { ok: false, status: 422, error: "Each message must have a parts array" };
    }

    let textLen = 0;
    let imageCount = 0;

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
        if (typeof p.mediaType !== "string" || !ALLOWED_IMAGE_MIME.has(p.mediaType)) {
          return { ok: false, status: 422, error: "Unsupported image mediaType" };
        }
        if (typeof p.url !== "string" || !p.url.startsWith("data:")) {
          return { ok: false, status: 422, error: "Image attachment must be a data URL" };
        }
        totalImageChars += p.url.length;
        if (totalImageChars > MAX_TOTAL_IMAGE_CHARS) {
          return {
            ok: false,
            status: 413,
            error: "Total image attachment size exceeds limit",
          };
        }
      }
    }

    validated.push(rawMsg as UIMessage);
  }

  return { ok: true, messages: validated };
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  const user = await getAuthUser(req);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const gate = aiChatLimiter.hit(user.id);
  if (!gate.allowed) {
    res.setHeader("Retry-After", String(gate.retryAfterSec));
    res.status(429).json({ error: "Too many AI requests — please try again shortly" });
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

  try {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "Invalid JSON body" });
      return;
    }
    const b = body as Record<string, unknown>;

    const checked = validateUiMessages(b.messages);
    if (!checked.ok) {
      res.status(checked.status).json({ error: checked.error });
      return;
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

    const apiKey = decryptSecret(settings.api_key_enc);
    const abortController = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const stream = await createAiChatStream({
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
      messages: checked.messages,
      currentDate,
      abortSignal: abortController.signal,
    });

    await pipeUIMessageStreamToResponse({
      response: res,
      stream,
    });
    return;
  } catch (err) {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (err instanceof AiConfigError || err instanceof AiProviderError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("Error in ai/chat handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
    return;
  }
}
