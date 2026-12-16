import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildOpenApiDocument } from "../src/lib/openapi";

function walkApiFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkApiFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function fileToOpenApiPath(file: string): string {
  const rel = path
    .relative(path.join(process.cwd(), "src", "pages", "api"), file)
    .replace(/\.ts$/, "")
    .replace(/\/index$/, "")
    .replace(/^index$/, "");
  const segments = rel
    .split(path.sep)
    .filter(Boolean)
    .map((seg) => seg.replace(/^\[([^\]]+)\]$/, "{$1}"));
  return "/" + segments.join("/");
}

describe("OpenAPI completeness", () => {
  it("documents every REST route under src/pages/api", () => {
    const doc = buildOpenApiDocument("https://example.com");
    const paths = doc.paths as Record<string, Record<string, unknown>>;
    const apiFiles = walkApiFiles(path.join(process.cwd(), "src", "pages", "api"));

    for (const file of apiFiles) {
      const routePath = fileToOpenApiPath(file);
      if (
        routePath === "/auth/{...all}" ||
        routePath === "/mcp" ||
        routePath === "/openapi.json" ||
        routePath === "/scalar.js" ||
        // Internal, session-only admin UI endpoint — intentionally not in public API docs.
        routePath === "/admin/overview"
      ) {
        continue;
      }
      assert.ok(paths[routePath], `Missing OpenAPI path for ${routePath} (${file})`);
    }
  });
});
