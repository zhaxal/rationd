import { EventEmitter } from "node:events";
import type { NextApiRequest, NextApiResponse } from "next";
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/database";
import { decryptSecret, encryptSecret } from "../src/lib/ai-crypto";
import { getMutatedFlagsForTools } from "../src/lib/ai-models";
import {
  AiConfigError,
  assertSafeResolvedHost,
  sanitizeSchemaForGemini,
  validateBaseUrl,
} from "../src/lib/ai-provider";
import { isRunAborted, startOrLookupRun } from "../src/lib/ai-runs";
import aiAttachmentsHandler from "../src/pages/api/ai/attachments";
import aiChatHandler from "../src/pages/api/ai/chat";
import aiModelsHandler from "../src/pages/api/ai/models";
import aiRunByIdHandler from "../src/pages/api/ai/runs/[id]";
import aiRunsHandler from "../src/pages/api/ai/runs/index";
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

  it("streams /api/ai/chat with Gemini tool calls and persists logged food entry", async () => {
    await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        apiKey: "AIzaSyMockedGeminiKey",
      },
    });

    const sseResponse = (events: unknown[]) =>
      new Response(
        events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join(""),
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        },
      );

    const originalFetch = globalThis.fetch;
    let fetchCount = 0;

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      fetchCount += 1;
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-goog-api-key"), "AIzaSyMockedGeminiKey");

      if (fetchCount === 1) {
        return sseResponse([
          {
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
                finishReason: "STOP",
              },
            ],
          },
        ]);
      }

      return sseResponse([
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Logged Greek Yogurt Bowl (250 kcal) for breakfast." }],
              },
              finishReason: "STOP",
            },
          ],
        },
      ]);
    }) as typeof fetch;

    try {
      const chatRes = await invokeHandler(aiChatHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          currentDate: "2026-09-15",
          messages: [
            {
              id: "msg-1",
              role: "user",
              parts: [{ type: "text", text: "Log a Greek yogurt bowl for breakfast" }],
            },
          ],
        },
      });
      assert.equal(chatRes.statusCode, 200);
      assert.ok(chatRes.body.includes("log_meal"));
      assert.ok(chatRes.body.includes("Greek Yogurt Bowl"));
      assert.ok(chatRes.body.includes("breakfast."));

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

  it("blocks hex IPv6, link-local, NAT64, .local/.internal, and DNS-rebound private hosts", async () => {
    for (const blocked of [
      "https://[::ffff:a9fe:a9fe]/v1",
      "https://[fe80::1]/v1",
      "https://[64:ff9b::10.0.0.1]/v1",
      "https://printer.local/v1",
      "https://metadata.google.internal/v1",
    ]) {
      assert.throws(() => validateBaseUrl(blocked), AiConfigError);
    }

    await assert.rejects(
      () =>
        assertSafeResolvedHost("https://api.attacker-rebind.example/v1", async () => [
          { address: "169.254.169.254", family: 4 },
        ]),
      AiConfigError,
    );
    await assert.rejects(
      () =>
        assertSafeResolvedHost("https://api.attacker-rebind.example/v1", async () => [
          { address: "10.0.0.5", family: 4 },
        ]),
      AiConfigError,
    );
    await assert.doesNotReject(() =>
      assertSafeResolvedHost("https://api.openai.com/v1", async () => [
        { address: "93.184.216.34", family: 4 },
      ]),
    );
  });

  it("rejects cross-provider/cross-baseUrl saved-key reuse and corrupt ciphertexts with 422", async () => {
    const saved = await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "openai_compatible",
        model: "gpt-4o-mini",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-secret-1234",
      },
    });
    assert.equal(saved.statusCode, 200);

    const switchProviderNoKey = await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: { provider: "anthropic", model: "claude-sonnet-4-5" },
    });
    assert.equal(switchProviderNoKey.statusCode, 422);

    const switchBaseNoKey = await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "openai_compatible",
        model: "gpt-4o-mini",
        baseUrl: "https://api.together.xyz/v1",
      },
    });
    assert.equal(switchBaseNoKey.statusCode, 422);

    const modelsCrossProvider = await invokeHandler(aiModelsHandler, {
      method: "POST",
      headers: { cookie },
      body: { provider: "openai" },
    });
    assert.equal(modelsCrossProvider.statusCode, 422);

    const modelsCrossBase = await invokeHandler(aiModelsHandler, {
      method: "POST",
      headers: { cookie },
      body: { provider: "openai_compatible", baseUrl: "https://api.together.xyz/v1" },
    });
    assert.equal(modelsCrossBase.statusCode, 422);

    await db
      .updateTable("ai_settings")
      .set({ api_key_enc: "v1:corrupt:bad:cipher" })
      .where("user_id", "=", userId)
      .execute();

    const badChat = await invokeHandler(aiChatHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        currentDate: "2026-09-15",
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hi" }] }],
      },
    });
    assert.equal(badChat.statusCode, 422);

    const badModels = await invokeHandler(aiModelsHandler, {
      method: "POST",
      headers: { cookie },
      body: { provider: "openai_compatible", baseUrl: "https://openrouter.ai/api/v1" },
    });
    assert.equal(badModels.statusCode, 422);
  });

  it("reports food mutations for delete_entry and save_favorite as well as logging tools", () => {
    for (const tool of [
      "log_meal",
      "log_meal_items",
      "delete_entry",
      "save_favorite",
      "save_product",
      "delete_product",
      "lookup_barcode",
    ]) {
      assert.equal(getMutatedFlagsForTools([tool]).food, true, `expected ${tool} to flag food`);
    }
  });

  it("stages image attachments, resolves attachment:// refs in chat, and deletes attachments", async () => {
    await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        apiKey: "AIzaSyAttachKey",
      },
    });

    const badMime = await invokeHandler(aiAttachmentsHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        mediaType: "image/svg+xml",
        dataBase64: Buffer.from("<svg/>").toString("base64"),
      },
    });
    assert.equal(badMime.statusCode, 422);

    const oversized = await invokeHandler(aiAttachmentsHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        mediaType: "image/png",
        dataBase64: Buffer.alloc(2_600_000, 1).toString("base64"),
      },
    });
    assert.equal(oversized.statusCode, 413);

    const pngBase64 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=",
      "base64",
    ).toString("base64");

    const staged = await invokeHandler(aiAttachmentsHandler, {
      method: "POST",
      headers: { cookie },
      body: { mediaType: "image/png", dataBase64: pngBase64, filename: "label.png" },
    });
    assert.equal(staged.statusCode, 201);
    const { id: attachmentId, mediaType, byteSize } = staged.json<{
      id: string;
      mediaType: string;
      byteSize: number;
    }>();
    assert.ok(attachmentId);
    assert.equal(mediaType, "image/png");
    assert.ok(byteSize > 0);

    const originalFetch = globalThis.fetch;
    let sawInlineImage = false;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (bodyStr.includes(pngBase64)) sawInlineImage = true;
      return new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Looks like a label." }] },
              finishReason: "STOP",
            },
          ],
        })}\n\n`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;

    try {
      const chatRes = await invokeHandler(aiChatHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          runId: "run_attach_check_1",
          currentDate: "2026-09-15",
          messages: [
            {
              id: "msg-att-1",
              role: "user",
              parts: [
                {
                  type: "file",
                  mediaType: "image/png",
                  filename: "label.png",
                  url: `attachment://${attachmentId}`,
                },
                { type: "text", text: "What is this?" },
              ],
            },
          ],
        },
      });
      assert.equal(chatRes.statusCode, 200);
      assert.equal(sawInlineImage, true);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const del = await invokeHandler(aiAttachmentsHandler, {
      method: "DELETE",
      headers: { cookie },
      query: { id: attachmentId },
    });
    assert.equal(del.statusCode, 200);
  });

  it("completes durable AI run after simulated client disconnect and replays same runId idempotently", async () => {
    await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        apiKey: "AIzaSyDetachedKey",
      },
    });

    const sseResponse = (events: unknown[]) =>
      new Response(
        events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join(""),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return sseResponse([
          {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        name: "log_meal",
                        args: {
                          name: "Oatmeal Bowl",
                          calories: 320,
                          protein: 12,
                          carbs: 54,
                          fat: 6,
                          mealType: "breakfast",
                          date: "2026-09-15",
                        },
                      },
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
          },
        ]);
      }
      return sseResponse([
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Saved Oatmeal Bowl (320 kcal)." }],
              },
              finishReason: "STOP",
            },
          ],
        },
      ]);
    }) as typeof fetch;

    const runId = "run_detached_pwa_01";
    try {
      const req = new EventEmitter() as unknown as NextApiRequest;
      Object.assign(req, {
        method: "POST",
        url: "/api/ai/chat",
        query: {},
        headers: { host: "localhost:3000", cookie },
        cookies: {},
        socket: { remoteAddress: "127.0.0.1" },
        body: {
          runId,
          currentDate: "2026-09-15",
          messages: [
            {
              id: "msg-detached",
              role: "user",
              parts: [{ type: "text", text: "Log oatmeal bowl 320 kcal" }],
            },
          ],
        },
      });

      const resHeaders: Record<string, string | string[]> = {};
      let writeCount = 0;
      let destroyed = false;
      const res = new EventEmitter() as unknown as NextApiResponse;
      Object.defineProperties(res, {
        headersSent: { get: () => writeCount > 0 },
        writableEnded: { get: () => destroyed },
        destroyed: { get: () => destroyed },
      });
      Object.assign(res, {
        statusCode: 200,
        status(code: number) {
          res.statusCode = code;
          return res;
        },
        writeHead(code: number) {
          res.statusCode = code;
          return res;
        },
        flushHeaders() {},
        setHeader(k: string, v: string | string[]) {
          resHeaders[k.toLowerCase()] = v;
          return res;
        },
        setHeaders(hdrs: Headers | Map<string, string | string[]>) {
          hdrs.forEach((v: string | string[], k: string) => {
            resHeaders[k.toLowerCase()] = v;
          });
          return res;
        },
        getHeader(name: string) {
          return resHeaders[name.toLowerCase()];
        },
        getHeaders() {
          return resHeaders;
        },
        hasHeader(name: string) {
          return name.toLowerCase() in resHeaders;
        },
        removeHeader(name: string) {
          delete resHeaders[name.toLowerCase()];
        },
        write() {
          writeCount += 1;
          if (writeCount === 1) {
            destroyed = true;
            req.emit("close");
            res.emit("close");
            return false;
          }
          throw new Error("ERR_STREAM_DESTROYED");
        },
        json(d: unknown) {
          void d;
          return res;
        },
        send(d: unknown) {
          void d;
          return res;
        },
        end() {
          destroyed = true;
          return res;
        },
      });

      await aiChatHandler(req, res);

      const entries = await db
        .selectFrom("food_entry")
        .selectAll()
        .where("user_id", "=", userId)
        .execute();
      assert.equal(entries.length, 1);
      assert.equal(entries[0].name, "Oatmeal Bowl");

      const statusRes = await invokeHandler(aiRunByIdHandler, {
        method: "GET",
        headers: { cookie },
        query: { id: runId },
      });
      assert.equal(statusRes.statusCode, 200);
      const runData = statusRes.json<{
        run: { status: string; mutated: { food: boolean }; responseMessage: { parts: Array<{ type: string; text?: string }> } | null };
      }>().run;
      assert.equal(runData.status, "completed");
      assert.equal(runData.mutated.food, true);
      assert.ok(runData.responseMessage);

      const listRes = await invokeHandler(aiRunsHandler, {
        method: "GET",
        headers: { cookie },
      });
      assert.equal(listRes.statusCode, 200);
      assert.ok(listRes.json<{ runs: Array<{ id: string }> }>().runs.some((r) => r.id === runId));

      // Replay with exact same runId does NOT invoke model fetch or duplicate food_entry
      const callsBeforeReplay = fetchCalls;
      const replayRes = await invokeHandler(aiChatHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          runId,
          currentDate: "2026-09-15",
          messages: [
            {
              id: "msg-detached",
              role: "user",
              parts: [{ type: "text", text: "Log oatmeal bowl 320 kcal" }],
            },
          ],
        },
      });
      assert.equal(replayRes.statusCode, 200);
      assert.equal(fetchCalls, callsBeforeReplay);
      assert.ok(replayRes.body.includes("Saved Oatmeal Bowl"));

      const entriesAfterReplay = await db
        .selectFrom("food_entry")
        .selectAll()
        .where("user_id", "=", userId)
        .execute();
      assert.equal(entriesAfterReplay.length, 1);

      const chatStateRes = await invokeHandler(aiChatHandler, {
        method: "GET",
        headers: { cookie },
      });
      assert.equal(chatStateRes.statusCode, 200);
      const chatState = chatStateRes.json<{
        messages: Array<{ id: string; role: string }>;
        activeRun: unknown;
      }>();
      assert.equal(chatState.activeRun, null);
      assert.deepEqual(
        chatState.messages.map((m) => [m.id, m.role]),
        [
          ["msg-detached", "user"],
          [`run-${runId}`, "assistant"],
        ],
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("cancels an active durable AI run via DELETE /api/ai/runs/[id]", async () => {
    const cancelRunId = "run_cancel_test_01";
    await startOrLookupRun(userId, {
      runId: cancelRunId,
      currentDate: "2026-09-15",
      messages: [],
    });

    const delRes = await invokeHandler(aiRunByIdHandler, {
      method: "DELETE",
      headers: { cookie },
      query: { id: cancelRunId },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json<{ ok: boolean; status: string }>().status, "aborted");
    assert.equal(await isRunAborted(userId, cancelRunId), true);

      const getRes = await invokeHandler(aiRunByIdHandler, {
        method: "GET",
        headers: { cookie },
        query: { id: cancelRunId },
      });
      assert.equal(getRes.statusCode, 200);
      assert.equal(getRes.json<{ run: { status: string } }>().run.status, "aborted");
    });

  it("persists multi-turn chat history on backend and syncs across GET /api/ai/chat", async () => {
    await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        apiKey: "AIzaSyPersistChatKey",
      },
    });

    const sseResponse = (events: unknown[]) =>
      new Response(
        events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join(""),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );

    const capturedBodies: string[] = [];
    const originalFetch = globalThis.fetch;
    let callNum = 0;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      callNum += 1;
      capturedBodies.push(typeof init?.body === "string" ? init.body : "");
      if (callNum === 1) {
        return sseResponse([
          {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        name: "log_meal",
                        args: {
                          name: "Two Boiled Eggs",
                          calories: 140,
                          protein: 12,
                          carbs: 1,
                          fat: 10,
                          mealType: "breakfast",
                          date: "2026-09-15",
                        },
                      },
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
          },
        ]);
      }
      if (callNum === 2) {
        return sseResponse([
          {
            candidates: [
              {
                content: { role: "model", parts: [{ text: "Logged two boiled eggs (140 kcal)." }] },
                finishReason: "STOP",
              },
            ],
          },
        ]);
      }
      return sseResponse([
        {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "You had 12g protein from those eggs." }] },
              finishReason: "STOP",
            },
          ],
        },
      ]);
    }) as typeof fetch;

    try {
      const turn1 = await invokeHandler(aiChatHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          runId: "run_persist_turn_1",
          currentDate: "2026-09-15",
          mode: "send",
          message: {
            id: "u-persist-1",
            role: "user",
            parts: [{ type: "text", text: "Log two boiled eggs" }],
          },
        },
      });
      assert.equal(turn1.statusCode, 200);

      const state1 = await invokeHandler(aiChatHandler, {
        method: "GET",
        headers: { cookie },
      });
      assert.equal(state1.statusCode, 200);
      const s1 = state1.json<{
        messages: Array<{ id: string; role: string; parts: Array<{ type: string; text?: string }> }>;
        activeRun: unknown;
      }>();
      assert.equal(s1.activeRun, null);
      assert.equal(s1.messages.length, 2);
      assert.equal(s1.messages[0].id, "u-persist-1");
      assert.equal(s1.messages[0].role, "user");
      assert.equal(s1.messages[1].id, "run-run_persist_turn_1");
      assert.equal(s1.messages[1].role, "assistant");

      // Turn 2 sends ONLY the single new user message; server supplies Turn 1 context
      const turn2 = await invokeHandler(aiChatHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          runId: "run_persist_turn_2",
          currentDate: "2026-09-15",
          mode: "send",
          message: {
            id: "u-persist-2",
            role: "user",
            parts: [{ type: "text", text: "How much protein was that?" }],
          },
        },
      });
      assert.equal(turn2.statusCode, 200);

      const secondTurnBody = capturedBodies[2] ?? "";
      assert.ok(secondTurnBody.includes("Log two boiled eggs"));
      assert.ok(secondTurnBody.includes("How much protein was that?"));

      const state2 = await invokeHandler(aiChatHandler, {
        method: "GET",
        headers: { cookie },
      });
      assert.equal(state2.statusCode, 200);
      const s2 = state2.json<{ messages: Array<{ id: string; role: string }> }>();
      assert.deepEqual(
        s2.messages.map((m) => [m.id, m.role]),
        [
          ["u-persist-1", "user"],
          ["run-run_persist_turn_1", "assistant"],
          ["u-persist-2", "user"],
          ["run-run_persist_turn_2", "assistant"],
        ],
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("extends sent photo TTL to 30 days, serves GET /api/ai/attachments with user isolation, and cascades on DELETE /api/ai/chat", async () => {
    await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        apiKey: "AIzaSyPhotoPersistKey",
      },
    });

    const pngBase64 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=",
      "base64",
    ).toString("base64");

    const staged = await invokeHandler(aiAttachmentsHandler, {
      method: "POST",
      headers: { cookie },
      body: { mediaType: "image/png", dataBase64: pngBase64, filename: "meal.png" },
    });
    assert.equal(staged.statusCode, 201);
    const { id: attId } = staged.json<{ id: string }>();

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Saved photo turn." }] },
              finishReason: "STOP",
            },
          ],
        })}\n\n`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      )) as typeof fetch;

    try {
      const chatRes = await invokeHandler(aiChatHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          runId: "run_photo_persist_1",
          currentDate: "2026-09-15",
          mode: "send",
          message: {
            id: "u-photo-1",
            role: "user",
            parts: [
              { type: "file", mediaType: "image/png", filename: "meal.png", url: `attachment://${attId}` },
              { type: "text", text: "What is this meal?" },
            ],
          },
        },
      });
      assert.equal(chatRes.statusCode, 200);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const attRow = await db
      .selectFrom("ai_attachment")
      .select(["expires_at"])
      .where("id", "=", attId)
      .executeTakeFirstOrThrow();
    const ttlDays = (Date.parse(attRow.expires_at) - Date.now()) / (24 * 60 * 60 * 1000);
    assert.ok(ttlDays > 25, `expected TTL > 25 days, got ${ttlDays}`);

    const getOwner = await invokeHandler(aiAttachmentsHandler, {
      method: "GET",
      headers: { cookie },
      query: { id: attId },
    });
    assert.equal(getOwner.statusCode, 200);
    assert.equal(getOwner.headers["content-type"], "image/png");
    assert.equal(getOwner.headers["x-content-type-options"], "nosniff");
    assert.deepEqual(getOwner.rawBody, Buffer.from(pngBase64, "base64"));

    const otherUser = await createTestUser("other-photo-user@example.com", "password123");
    const getOther = await invokeHandler(aiAttachmentsHandler, {
      method: "GET",
      headers: { cookie: otherUser.cookie },
      query: { id: attId },
    });
    assert.equal(getOther.statusCode, 404);

    const cleared = await invokeHandler(aiChatHandler, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.equal(cleared.statusCode, 200);

    const afterClearState = await invokeHandler(aiChatHandler, {
      method: "GET",
      headers: { cookie },
    });
    assert.deepEqual(afterClearState.json<{ messages: unknown[]; activeRun: unknown; latestRun: unknown }>(), {
      messages: [],
      activeRun: null,
      latestRun: null,
    });

    const getAfterClear = await invokeHandler(aiAttachmentsHandler, {
      method: "GET",
      headers: { cookie },
      query: { id: attId },
    });
    assert.equal(getAfterClear.statusCode, 404);
  });

  it("supports server-backed mode=regenerate with persisted photos without duplicating user message", async () => {
    await invokeHandler(aiSettingsHandler, {
      method: "PUT",
      headers: { cookie },
      body: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        apiKey: "AIzaSyRegenKey",
      },
    });

    const pngBase64 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=",
      "base64",
    ).toString("base64");

    const staged = await invokeHandler(aiAttachmentsHandler, {
      method: "POST",
      headers: { cookie },
      body: { mediaType: "image/png", dataBase64: pngBase64, filename: "regen.png" },
    });
    const { id: attId } = staged.json<{ id: string }>();

    const originalFetch = globalThis.fetch;
    let attempt = 0;
    let sawImageOnRegen = false;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      attempt += 1;
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (attempt === 2 && bodyStr.includes(pngBase64)) {
        sawImageOnRegen = true;
      }
      return new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: attempt === 1 ? "First answer." : "Regenerated answer." }],
              },
              finishReason: "STOP",
            },
          ],
        })}\n\n`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;

    try {
      const initial = await invokeHandler(aiChatHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          runId: "run_regen_initial_1",
          currentDate: "2026-09-15",
          mode: "send",
          message: {
            id: "u-regen-1",
            role: "user",
            parts: [
              { type: "file", mediaType: "image/png", filename: "regen.png", url: `attachment://${attId}` },
              { type: "text", text: "Analyze label" },
            ],
          },
        },
      });
      assert.equal(initial.statusCode, 200);

      const regen = await invokeHandler(aiChatHandler, {
        method: "POST",
        headers: { cookie },
        body: {
          runId: "run_regen_retry_2",
          currentDate: "2026-09-15",
          mode: "regenerate",
        },
      });
      assert.equal(regen.statusCode, 200);
      assert.equal(sawImageOnRegen, true);

      const state = await invokeHandler(aiChatHandler, {
        method: "GET",
        headers: { cookie },
      });
      const data = state.json<{
        messages: Array<{ id: string; role: string; parts: Array<{ type: string; text?: string }> }>;
      }>();
      assert.equal(data.messages.length, 2);
      assert.equal(data.messages[0].id, "u-regen-1");
      assert.equal(data.messages[1].id, "run-run_regen_retry_2");
      const textPart = data.messages[1].parts.find((p) => p.type === "text");
      assert.equal(textPart?.text, "Regenerated answer.");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("auto-finalizes stale crashed running runs during GET /api/ai/chat", async () => {
    const staleRunId = "run_stale_crash_01";
    await startOrLookupRun(userId, {
      runId: staleRunId,
      currentDate: "2026-09-15",
      messages: [],
    });
    const staleIso = new Date(Date.now() - 120_000).toISOString();
    await db
      .updateTable("ai_chat_run")
      .set({ updated_at: staleIso })
      .where("id", "=", staleRunId)
      .execute();

    const stateRes = await invokeHandler(aiChatHandler, {
      method: "GET",
      headers: { cookie },
    });
    assert.equal(stateRes.statusCode, 200);
    const data = stateRes.json<{
      activeRun: unknown;
      latestRun: { id: string; status: string; error: string | null } | null;
    }>();
    assert.equal(data.activeRun, null);
    assert.equal(data.latestRun?.id, staleRunId);
    assert.equal(data.latestRun?.status, "error");
    assert.ok(data.latestRun?.error);
  });
});
