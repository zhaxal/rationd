import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { decryptSecret } from "@/lib/ai-crypto";
import {
  AiConfigError,
  AiProviderError,
  isAiProvider,
  runAiChat,
  type AiChatImage,
  type AiChatMessage,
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
const MAX_TOTAL_IMAGE_B64 = 6_000_000;

const aiChatLimiter = new RateLimiter(30, 15 * 60 * 1000);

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

    if (!Array.isArray(b.messages) || b.messages.length === 0 || b.messages.length > MAX_MESSAGES) {
      res.status(422).json({
        error: `messages must be an array of 1 to ${MAX_MESSAGES} messages`,
      });
      return;
    }

    let totalImageChars = 0;
    const messages: AiChatMessage[] = [];

    for (const rawMsg of b.messages) {
      if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) {
        res.status(422).json({ error: "Each message must be an object" });
        return;
      }
      const m = rawMsg as Record<string, unknown>;
      if (m.role !== "user" && m.role !== "assistant") {
        res.status(422).json({ error: "Each message role must be user or assistant" });
        return;
      }
      if (typeof m.text !== "string" || m.text.length > MAX_TEXT_LEN) {
        res.status(422).json({
          error: `Each message text must be a string up to ${MAX_TEXT_LEN} characters`,
        });
        return;
      }

      let images: AiChatImage[] | undefined;
      if (m.images !== undefined) {
        if (!Array.isArray(m.images) || m.images.length > MAX_IMAGES_PER_MESSAGE) {
          res.status(422).json({
            error: `At most ${MAX_IMAGES_PER_MESSAGE} images per message`,
          });
          return;
        }
        images = [];
        for (const rawImg of m.images) {
          if (!rawImg || typeof rawImg !== "object" || Array.isArray(rawImg)) {
            res.status(422).json({ error: "Invalid image attachment" });
            return;
          }
          const img = rawImg as Record<string, unknown>;
          if (typeof img.mimeType !== "string" || !ALLOWED_IMAGE_MIME.has(img.mimeType)) {
            res.status(422).json({ error: "Unsupported image mimeType" });
            return;
          }
          if (typeof img.data !== "string" || !img.data.trim()) {
            res.status(422).json({ error: "Image data must be a non-empty base64 string" });
            return;
          }
          const cleanB64 = img.data.replace(/^data:[^;]+;base64,/, "").trim();
          totalImageChars += cleanB64.length;
          if (totalImageChars > MAX_TOTAL_IMAGE_B64) {
            res.status(413).json({ error: "Total image attachment size exceeds limit" });
            return;
          }
          images.push({ mimeType: img.mimeType, data: cleanB64 });
        }
      }

      if (!m.text.trim() && (!images || images.length === 0)) {
        res.status(422).json({ error: "Message cannot be empty" });
        return;
      }

      messages.push({
        role: m.role,
        text: m.text,
        ...(images && images.length > 0 ? { images } : {}),
      });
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
    const result = await runAiChat({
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
      messages,
      currentDate,
    });

    res.status(200).json(result);
    return;
  } catch (err) {
    if (err instanceof AiConfigError || err instanceof AiProviderError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("Error in ai/chat handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
    return;
  }
}
