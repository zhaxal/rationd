import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { AiCryptoError, decryptSecret } from "@/lib/ai-crypto";
import {
  AiConfigError,
  AiProviderError,
  isAiProvider,
  listProviderModels,
  validateBaseUrl,
} from "@/lib/ai-provider";
import { checkSameOriginCsrf, getAuthUser, RateLimiter } from "@/lib/get-user";

const modelListLimiter = new RateLimiter(20, 15 * 60 * 1000);

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  if (!checkSameOriginCsrf(req, res)) return;

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const gate = modelListLimiter.hit(user.id);
  if (!gate.allowed) {
    res.setHeader("Retry-After", String(gate.retryAfterSec));
    res.status(429).json({ error: "Too many model list requests — try again shortly" });
    return;
  }

  try {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "Invalid JSON body" });
      return;
    }
    const b = body as Record<string, unknown>;

    if (!isAiProvider(b.provider)) {
      res.status(422).json({ error: "Invalid provider" });
      return;
    }
    const provider = b.provider;

    let baseUrl: string | null = null;
    if (provider === "openai_compatible") {
      if (typeof b.baseUrl !== "string") {
        res.status(422).json({ error: "baseUrl is required for OpenAI-compatible providers" });
        return;
      }
      baseUrl = validateBaseUrl(b.baseUrl);
    }

    const rawKey = typeof b.apiKey === "string" ? b.apiKey.trim() : "";
    if (rawKey.length > 512) {
      res.status(422).json({ error: "apiKey must be 512 characters or fewer" });
      return;
    }

    let apiKey = rawKey;
    if (!apiKey) {
      const saved = await db
        .selectFrom("ai_settings")
        .select(["provider", "base_url", "api_key_enc"])
        .where("user_id", "=", user.id)
        .executeTakeFirst();

      if (
        !saved ||
        saved.provider !== provider ||
        (provider === "openai_compatible" && (saved.base_url ?? null) !== baseUrl)
      ) {
        res.status(422).json({ error: "Enter your API key to fetch models for this provider or Base URL" });
        return;
      }
      apiKey = decryptSecret(saved.api_key_enc);
    }

    const models = await listProviderModels({ provider, apiKey, baseUrl });
    res.status(200).json({ models });
    return;
  } catch (err) {
    if (err instanceof AiConfigError || err instanceof AiProviderError || err instanceof AiCryptoError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("Error in ai/models handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
    return;
  }
}
