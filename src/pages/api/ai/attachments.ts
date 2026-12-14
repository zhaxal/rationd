import type { NextApiRequest, NextApiResponse } from "next";
import { AiRunError, ALLOWED_ATTACHMENT_MIME, createAttachment, deleteAttachment } from "@/lib/ai-runs";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";

export const config = {
  api: {
    bodyParser: {
      sizeLimit: "4mb",
    },
  },
};

function parseAttachmentInput(body: Record<string, unknown>): {
  mediaType: string;
  dataBase64: string;
  filename: string | null;
} | null {
  const filename = typeof body.filename === "string" ? body.filename : null;

  if (typeof body.dataUrl === "string") {
    const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(body.dataUrl);
    if (!m) return null;
    return {
      mediaType: m[1].toLowerCase(),
      dataBase64: m[2],
      filename,
    };
  }

  if (typeof body.mediaType === "string" && typeof body.dataBase64 === "string") {
    return {
      mediaType: body.mediaType.toLowerCase(),
      dataBase64: body.dataBase64,
      filename,
    };
  }

  return null;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!checkSameOriginCsrf(req, res)) return;

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  if (req.method === "POST") {
    try {
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({ error: "Invalid JSON body" });
        return;
      }

      const parsed = parseAttachmentInput(body as Record<string, unknown>);
      if (!parsed) {
        res.status(422).json({
          error: "Provide mediaType + dataBase64 or a valid base64 dataUrl",
        });
        return;
      }
      if (!ALLOWED_ATTACHMENT_MIME.has(parsed.mediaType)) {
        res.status(422).json({ error: "Unsupported image mediaType" });
        return;
      }

      const saved = await createAttachment(user.id, parsed);
      res.status(201).json(saved);
      return;
    } catch (err) {
      if (err instanceof AiRunError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error("Error in ai/attachments POST handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  if (req.method === "DELETE") {
    try {
      const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
      if (!id) {
        res.status(422).json({ error: "id query parameter is required" });
        return;
      }
      await deleteAttachment(user.id, id);
      res.status(200).json({ ok: true });
      return;
    } catch (err) {
      console.error("Error in ai/attachments DELETE handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  res.setHeader("Allow", ["POST", "DELETE"]);
  res.status(405).end(`Method ${req.method} Not Allowed`);
}
