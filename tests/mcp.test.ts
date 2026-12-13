import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/database";
import mcpHandler from "../src/pages/api/mcp";
import { createTestUser, invokeHandler } from "./helpers";

describe("MCP server (/api/mcp)", () => {
  let apiKey = "";

  beforeEach(async () => {
    await db.deleteFrom("user").execute();
    const u = await createTestUser();
    apiKey = u.apiKey;
  });

  it("handles initialize, ping, tools/list, resources/list publicly and enforces auth on tools/call", async () => {
    const initRes = await invokeHandler(mcpHandler, {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      },
    });
    assert.equal(initRes.statusCode, 200);
    assert.equal(initRes.json<{ result: { serverInfo: { name: string } } }>().result.serverInfo.name, "rationd");

    const toolsRes = await invokeHandler(mcpHandler, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    });
    assert.equal(toolsRes.json<{ result: { tools: unknown[] } }>().result.tools.length, 22);

    const resList = await invokeHandler(mcpHandler, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 3, method: "resources/list" },
    });
    assert.equal(resList.json<{ result: { resources: unknown[] } }>().result.resources.length, 5);

    const unauth = await invokeHandler(mcpHandler, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_summary", arguments: {} } },
    });
    assert.equal(unauth.statusCode, 200);
    assert.equal(unauth.json<{ error: { code: number } }>().error.code, -32001);
  });

  it("saves products, logs meals, reads resources, and suggests workouts via ?key=", async () => {
    const saveProd = await invokeHandler(mcpHandler, {
      method: "POST",
      query: { key: apiKey },
      body: {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "save_product",
          arguments: { name: "Whey", calories: 400, protein: 80, servingSize: 30, servingUnit: "g" },
        },
      },
    });
    const prodText = saveProd.json<{ result: { content: Array<{ text: string }> } }>().result.content[0].text;
    const match = /productId: ([a-f0-9-]+)/i.exec(prodText);
    assert.ok(match);

    const logRes = await invokeHandler(mcpHandler, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      body: {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "log_meal",
          arguments: { productId: match[1], quantity: 1, unit: "serving", mealType: "snack" },
        },
      },
    });
    assert.ok(
      logRes.json<{ result: { content: Array<{ text: string }> } }>().result.content[0].text.includes("120 kcal"),
    );

    const readRes = await invokeHandler(mcpHandler, {
      method: "POST",
      query: { key: apiKey },
      body: {
        jsonrpc: "2.0",
        id: 12,
        method: "resources/read",
        params: { uri: "diet://today/summary" },
      },
    });
    const summaryJson = JSON.parse(
      readRes.json<{ result: { contents: Array<{ text: string }> } }>().result.contents[0].text,
    );
    assert.equal(summaryJson.totals.calories, 120);

    const logW = await invokeHandler(mcpHandler, {
      method: "POST",
      query: { key: apiKey },
      body: {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "log_workout",
          arguments: { date: "2026-09-01", title: "Push Day", note: "Bench Press\n- 80kg x 10" },
        },
      },
    });
    assert.equal(logW.statusCode, 200);

    const suggest = await invokeHandler(mcpHandler, {
      method: "POST",
      query: { key: apiKey },
      body: {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "suggest_next_workout", arguments: { routine: "Push Day" } },
      },
    });
    const suggestText = suggest.json<{ result: { content: Array<{ text: string }> } }>().result.content[0].text;
    assert.ok(suggestText.includes("82.5kg x 8"));

    // import_workouts defaults overwrite to false and skips existing days
    const impSkip = await invokeHandler(mcpHandler, {
      method: "POST",
      query: { key: apiKey },
      body: {
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: {
          name: "import_workouts",
          arguments: {
            workouts: [
              { date: "2026-09-01", title: "Replaced", note: "Squat\n- 100kg x 5" },
              { date: "2026-09-02", title: "Legs", note: "Squat\n- 100kg x 5" },
            ],
          },
        },
      },
    });
    const impSkipText = impSkip.json<{ result: { content: Array<{ text: string }> } }>().result.content[0].text;
    assert.ok(impSkipText.includes("1 new, 0 updated"));

    // Original 2026-09-01 workout remains intact
    const getOrig = await invokeHandler(mcpHandler, {
      method: "POST",
      query: { key: apiKey },
      body: {
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: { name: "get_workout", arguments: { date: "2026-09-01" } },
      },
    });
    assert.ok(getOrig.json<{ result: { content: Array<{ text: string }> } }>().result.content[0].text.includes("Bench Press"));
  });
});
