import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/database";
import { decryptSecret, encryptSecret } from "../src/lib/ai-crypto";
import {
  AiConfigError,
  sanitizeSchemaForGemini,
  validateBaseUrl,
} from "../src/lib/ai-provider";
import aiChatHandler from "../src/pages/api/ai/chat";
import aiModelsHandler from "../src/pages/api/ai/models";
import aiSettingsHandler from "../src/pages/api/ai/settings";
import mcpHandler from "../src/pages/api/mcp";
import workoutsHandler from "../src/pages/api/workouts/index";
import { createTestUser, invokeHandler } from "./helpers";

describe("in-app BYOK AI assistant", () => {
  let userId = "";
  let cookie = "";
  let apiKey = "";

  beforeEach(async () => {
    await db.deleteFrom("user").execute();
    const u = await createTestUser();
    userId = u.id;
    cookie = u.cookie;
    apiKey = u.apiKey;
  });

  it("encrypts and decrypts secrets and rejects tampered ciphertexts", () => {
    const secret = "AIzaSyExampleKey1234567890";
    const enc = encryptSecret(secret);
    assert.ok(enc.startsWith("v1:"));
    assert.ok(!enc.includes(secret));
    assert.equal(decryptSecret(enc), secret);

    const parts = enc.split(":");
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -2)}AA`;
    assert.throws(() => decryptSecret(tampered));
    assert.throws(() => decryptSecret("not-a-valid-payload"));
  });

  it("blocks SSRF / private / non-https baseUrls and allows valid https URLs", () => {
    assert.equal(
      validateBaseUrl("https://openrouter.ai/api/v1/"),
      "https://openrouter.ai/api/v1",
    );
    assert.throws(() => validateBaseUrl("http://169.254.169.254/latest/meta-data"), AiConfigError);
    assert.throws(() => validateBaseUrl("https://169.254.169.254/latest/meta-data"), AiConfigError);
    assert.throws(() => validateBaseUrl("https://10.0.0.1/v1"), AiConfigError);
    assert.throws(() => validateBaseUrl("https://192.168.1.50/v1"), AiConfigError);
    assert.throws(() => validateBaseUrl("file:///etc/passwd"), AiConfigError);
  });

  it("sanitizes JSON schema for Gemini function declarations", () => {
    const cleaned = sanitizeSchemaForGemini({
      type: "object",
      additionalProperties: false,
      $schema: "http://json-schema.org/draft-07/schema#",
      properties: {
        qty: { type: ["number", "null"], default: 1, description: "Amount" },
        tags: {
          type: "array",
          items: { type: "string", additionalProperties: false },
        },
      },
      required: ["qty"],
    });

    assert.equal(cleaned.additionalProperties, undefined);
    assert.equal(cleaned.$schema, undefined);
    const props = cleaned.properties as Record<string, Record<string, unknown>>;
    assert.equal(props.qty.type, "number");
    assert.equal(props.qty.nullable, true);
    assert.equal(props.qty.default, undefined);
    assert.equal((props.tags.items as Record<string, unknown>).additionalProperties, undefined);
  });

  it("manages AI settings with encrypted key storage and never exposes plaintext key", async () => {
    const initial = await invokeHandler(aiSettingsHandler, {
      method: "GET",
      headers: { cookie },
    });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json<{ configured: boolean }>().configured, false);

    const put1 = await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        apiKey: "AIzaSyMyRealSecret9999",
      },
    });
    assert.equal(put1.statusCode, 200);
    assert.ok(!put1.body.includes("AIzaSyMyRealSecret9999"));
    assert.equal(put1.json<{ keyHint: string; configured: boolean }>().configured, true);
    assert.equal(put1.json<{ keyHint: string }>().keyHint, "…9999");

    const row = await db
      .selectFrom("ai_settings")
      .selectAll()
      .where("user_id", "=", userId)
      .executeTakeFirstOrThrow();
    assert.ok(!row.api_key_enc.includes("AIzaSyMyRealSecret9999"));
    assert.equal(decryptSecret(row.api_key_enc), "AIzaSyMyRealSecret9999");

    // Update model without resending apiKey preserves existing encrypted key
    const put2 = await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-neon",
      },
    });
    assert.equal(put2.statusCode, 200);
    assert.equal(put2.json<{ model: string; keyHint: string }>().model, "gemini-4-neon");
    assert.equal(put2.json<{ keyHint: string }>().keyHint, "…9999");

    const del = await invokeHandler(aiSettingsHandler, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.equal(del.statusCode, 200);

    const afterDel = await invokeHandler(aiSettingsHandler, {
      method: "GET",
      headers: { cookie },
    });
    assert.equal(afterDel.json<{ configured: boolean }>().configured, false);
  });

  it("draft_workout_from_previous prefills comments with previous weights and skips overwrite by default", async () => {
    const savePrev = await invokeHandler(workoutsHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        date: "2026-09-10",
        title: "Upper Day",
        rawNote: "# Upper Day\n\nBench Press\n- 80kg x 8\n- 82.5kg x 6\n\nPull-up\n- BW x 10",
      },
    });
    assert.equal(savePrev.statusCode, 200);

    const draft1 = await invokeHandler(mcpHandler, {
      method: "POST",
      query: { key: apiKey },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "draft_workout_from_previous",
          arguments: { routine: "Upper Day", date: "2026-09-14" },
        },
      },
    });
    assert.equal(draft1.statusCode, 200);
    const text1 = draft1.json<{ result: { content: Array<{ text: string }> } }>().result.content[0].text;
    assert.ok(text1.includes("// prev (2026-09-10): 80kg × 8, 82.5kg × 6"));

    const getDrafted = await invokeHandler(workoutsHandler, {
      method: "GET",
      query: { date: "2026-09-14" },
      headers: { cookie },
    });
    assert.equal(getDrafted.statusCode, 200);
    const savedNote = getDrafted.json<{ workout: { rawNote: string; title: string } }>().workout;
    assert.equal(savedNote.title, "Upper Day");
    assert.ok(savedNote.rawNote.includes("Bench Press\n// prev (2026-09-10):"));

    // Calling again for the same date skips overwriting by default
    const draft2 = await invokeHandler(mcpHandler, {
      method: "POST",
      query: { key: apiKey },
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "draft_workout_from_previous",
          arguments: { routine: "Upper Day", date: "2026-09-14" },
        },
      },
    });
    const text2 = draft2.json<{ result: { content: Array<{ text: string }> } }>().result.content[0].text;
    assert.ok(text2.includes("already exists"));
  });

  it("runs /api/ai/chat with Gemini tool calls and persists logged food entry", async () => {
    await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        apiKey: "AIzaSyMockedGeminiKey",
      },
    });

    const originalFetch = globalThis.fetch;
    let fetchCount = 0;

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      fetchCount += 1;
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-goog-api-key"), "AIzaSyMockedGeminiKey");

      if (fetchCount === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        name: "log_meal",
                        args: {
                          name: "Greek Yogurt Bowl",
                          calories: 250,
                          protein: 22,
                          carbs: 18,
                          fat: 8,
                          mealType: "breakfast",
                          date: "2026-09-15",
                        },
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Logged Greek Yogurt Bowl (250 kcal) for breakfast." }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const chatRes = await invokeHandler(aiChatHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          currentDate: "2026-09-15",
          messages: [{ role: "user", text: "Log a Greek yogurt bowl for breakfast" }],
        },
      });
      assert.equal(chatRes.statusCode, 200);
      const body = chatRes.json<{
        reply: string;
        toolCalls: Array<{ name: string; ok: boolean }>;
        mutated: { food: boolean; workout: boolean };
      }>();
      assert.equal(body.reply, "Logged Greek Yogurt Bowl (250 kcal) for breakfast.");
      assert.equal(body.mutated.food, true);
      assert.equal(body.mutated.workout, false);
      assert.deepEqual(
        body.toolCalls.map((t) => ({ name: t.name, ok: t.ok })),
        [{ name: "log_meal", ok: true }],
      );

      const entries = await db
        .selectFrom("food_entry")
        .selectAll()
        .where("user_id", "=", userId)
        .execute();
      assert.equal(entries.length, 1);
      assert.equal(entries[0].name, "Greek Yogurt Bowl");
      assert.equal(entries[0].calories, 250);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fetches available models from provider using saved encrypted key", async () => {
    await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        apiKey: "AIzaSySavedKeyForList",
      },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(
        String(input),
        "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
      );
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-goog-api-key"), "AIzaSySavedKeyForList");
      return new Response(
        JSON.stringify({
          models: [
            { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-4-hydrogen", supportedGenerationMethods: ["generateContent"] },
            { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const res = await invokeHandler(aiModelsHandler, {
        method: "POST",
        headers: { cookie },
        body: { provider: "gemini" },
      });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json<{ models: string[] }>().models, [
        "gemini-4-hydrogen",
        "gemini-3.5-flash-lite",
        "gemini-2.5-flash",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
