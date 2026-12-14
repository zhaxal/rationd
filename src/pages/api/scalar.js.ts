import fs from "node:fs";
import path from "node:path";
import type { NextApiRequest, NextApiResponse } from "next";

let cachedBundle: string | null = null;

export const config = {
  api: {
    responseLimit: false,
  },
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  try {
    if (!cachedBundle) {
      const filePath = path.join(
        process.cwd(),
        "node_modules",
        "@scalar",
        "api-reference",
        "dist",
        "browser",
        "standalone.js",
      );
      cachedBundle = fs.readFileSync(filePath, "utf8");
    }
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.status(200).send(cachedBundle);
  } catch (error) {
    console.error("Failed to load Scalar bundle:", error);
    res.status(500).json({ error: "Failed to load API reference script" });
  }
}
