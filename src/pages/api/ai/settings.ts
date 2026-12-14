import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { encryptSecret, makeKeyHint } from "@/lib/ai-crypto";
import {
  AiConfigError,
  DEFAULT_MODELS,
  isAiProvider,
  validateBaseUrl,
} from "@/lib/ai-provider";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";

function isoTimestamp(v: unknown): string | null {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { method } = req;
  if (!checkSameOriginCsrf(req, res)) return;

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  switch (method) {
    case "GET": {
      try {
        const row = await db
          .selectFrom("ai_settings")
          .select(["provider", "model", "base_url", "key_hint", "updated_at"])
          .where("user_id", "=", user.id)
          .executeTakeFirst();

        res.status(200).json({
          configured: Boolean(row),
          provider: row?.provider ?? "gemini",
          model: row?.model ?? DEFAULT_MODELS.gemini,
          baseUrl: row?.base_url ?? null,
          keyHint: row?.key_hint ?? null,
          updatedAt: isoTimestamp(row?.updated_at),
        });
        return;
      } catch (err) {
        console.error("Error in ai/settings GET handler:", err);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    case "PUT": {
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

        const model = typeof b.model === "string" ? b.model.trim() : "";
        if (!model || model.length > 120) {
          res.status(422).json({ error: "model is required (1-120 chars)" });
          return;
        }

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

        const existing = await db
          .selectFrom("ai_settings")
          .select(["user_id", "provider", "base_url", "api_key_enc", "key_hint"])
          .where("user_id", "=", user.id)
          .executeTakeFirst();

        if (!rawKey && !existing) {
          res.status(422).json({ error: "apiKey is required" });
          return;
        }

        const providerChanged = Boolean(existing && existing.provider !== provider);
        const baseUrlChanged = Boolean(
          existing &&
            provider === "openai_compatible" &&
            (existing.base_url ?? null) !== baseUrl,
        );

        if (!rawKey && (providerChanged || baseUrlChanged)) {
          res.status(422).json({
            error: "Enter a new API key when changing the provider or Base URL",
          });
          return;
        }

        const apiKeyEnc = rawKey ? encryptSecret(rawKey) : existing!.api_key_enc;
        const keyHint = rawKey ? makeKeyHint(rawKey) : existing!.key_hint;
        const now = new Date().toISOString();

        await db
          .insertInto("ai_settings")
          .values({
            user_id: user.id,
            provider,
            model,
            base_url: baseUrl,
            api_key_enc: apiKeyEnc,
            key_hint: keyHint,
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.column("user_id").doUpdateSet({
              provider,
              model,
              base_url: baseUrl,
              api_key_enc: apiKeyEnc,
              key_hint: keyHint,
              updated_at: now,
            }),
          )
          .execute();

        res.status(200).json({
          configured: true,
          provider,
          model,
          baseUrl,
          keyHint,
          updatedAt: now,
        });
        return;
      } catch (err) {
        if (err instanceof AiConfigError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        console.error("Error in ai/settings PUT handler:", err);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    case "DELETE": {
      try {
        await db.deleteFrom("ai_settings").where("user_id", "=", user.id).execute();
        res.status(200).json({ ok: true });
        return;
      } catch (err) {
        console.error("Error in ai/settings DELETE handler:", err);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "PUT", "DELETE"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
