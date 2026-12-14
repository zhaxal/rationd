export const MAX_COMPRESSED_BYTES = 350_000;
const MAX_PREVIEW_DIM = 180;

export interface CompressedImageResult {
  blob: Blob;
  mediaType: "image/jpeg" | "image/webp" | "image/png";
  dataBase64: string;
  byteSize: number;
  filename: string;
  previewDataUrl: string;
}

const EXT_TO_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
};

export async function detectImageMime(file: File): Promise<string | null> {
  if (file.type && file.type.startsWith("image/")) {
    return file.type.toLowerCase();
  }
  try {
    const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      header.length >= 8 &&
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47
    ) {
      return "image/png";
    }
    if (
      header.length >= 12 &&
      header[0] === 0x52 &&
      header[1] === 0x49 &&
      header[2] === 0x46 &&
      header[3] === 0x46 &&
      header[8] === 0x57 &&
      header[9] === 0x45 &&
      header[10] === 0x42 &&
      header[11] === 0x50
    ) {
      return "image/webp";
    }
    if (header.length >= 6 && header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46) {
      return "image/gif";
    }
    if (
      header.length >= 12 &&
      header[4] === 0x66 &&
      header[5] === 0x74 &&
      header[6] === 0x79 &&
      header[7] === 0x70
    ) {
      return "image/heic";
    }
  } catch {
    // Fallback to extension
  }

  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return EXT_TO_MIME[ext] ?? null;
}

export async function isLikelyImageFile(file: File): Promise<boolean> {
  const mime = await detectImageMime(file);
  return mime !== null && mime.startsWith("image/");
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: "image/jpeg" | "image/webp" | "image/png",
  quality: number,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error("Could not encode compressed image"));
      },
      mime,
      quality,
    );
  });
}

async function decodeDrawable(
  file: File,
  targetMaxDim?: number,
): Promise<{
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === "function") {
    try {
      const probe = await createImageBitmap(file);
      const origW = probe.width;
      const origH = probe.height;
      if (targetMaxDim && (origW > targetMaxDim || origH > targetMaxDim)) {
        probe.close?.();
        const scale = targetMaxDim / Math.max(origW, origH);
        const w = Math.max(1, Math.round(origW * scale));
        const h = Math.max(1, Math.round(origH * scale));
        const resized = await createImageBitmap(file, {
          resizeWidth: w,
          resizeHeight: h,
          resizeQuality: "high",
        });
        return {
          width: resized.width,
          height: resized.height,
          draw: (ctx, dw, dh) => ctx.drawImage(resized, 0, 0, dw, dh),
          cleanup: () => resized.close?.(),
        };
      }
      return {
        width: origW,
        height: origH,
        draw: (ctx, dw, dh) => ctx.drawImage(probe, 0, 0, dw, dh),
        cleanup: () => probe.close?.(),
      };
    } catch {
      // Fallback below to HTMLImageElement + objectURL
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("Could not decode image file"));
      img.src = objectUrl;
    });
    if (typeof img.decode === "function") {
      await img.decode().catch(() => undefined);
    }
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, dw, dh) => ctx.drawImage(img, 0, 0, dw, dh),
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

export async function compressImageFile(file: File): Promise<CompressedImageResult> {
  const detectedMime = await detectImageMime(file);
  if (!detectedMime) {
    throw new Error(`Unsupported file "${file.name || "attachment"}" — attach a photo image`);
  }

  const attempts: Array<{ maxDim: number; quality: number }> = [
    { maxDim: 1280, quality: 0.82 },
    { maxDim: 1280, quality: 0.68 },
    { maxDim: 960, quality: 0.62 },
    { maxDim: 800, quality: 0.52 },
  ];

  const drawable = await decodeDrawable(file, 1280);
  const canvas = document.createElement("canvas");
  const previewCanvas = document.createElement("canvas");

  try {
    let bestBlob: Blob | null = null;
    for (const step of attempts) {
      let w = drawable.width;
      let h = drawable.height;
      if (w > step.maxDim || h > step.maxDim) {
        const scale = step.maxDim / Math.max(w, h);
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
      }
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("Could not allocate image canvas");
      }
      ctx.clearRect(0, 0, w, h);
      drawable.draw(ctx, w, h);

      const candidate = await canvasToBlob(canvas, "image/jpeg", step.quality);
      bestBlob = candidate;
      if (candidate.size <= MAX_COMPRESSED_BYTES) {
        break;
      }
    }

    if (!bestBlob || bestBlob.size > 1_800_000) {
      throw new Error("Compressed image is still too large to upload safely");
    }

    // Small thumbnail data URL for persistent IndexedDB message previews
    const prevScale = Math.min(1, MAX_PREVIEW_DIM / Math.max(drawable.width, drawable.height));
    const pw = Math.max(1, Math.round(drawable.width * prevScale));
    const ph = Math.max(1, Math.round(drawable.height * prevScale));
    previewCanvas.width = pw;
    previewCanvas.height = ph;
    const pctx = previewCanvas.getContext("2d");
    let previewDataUrl = "";
    if (pctx) {
      pctx.drawImage(canvas, 0, 0, pw, ph);
      previewDataUrl = previewCanvas.toDataURL("image/jpeg", 0.65);
    }

    const dataBase64 = await blobToBase64(bestBlob);
    const filename = (file.name || "photo.jpg").replace(/\.[^.]+$/, "") + ".jpg";

    return {
      blob: bestBlob,
      mediaType: "image/jpeg",
      dataBase64,
      byteSize: bestBlob.size,
      filename,
      previewDataUrl,
    };
  } finally {
    drawable.cleanup();
    // Explicitly release iOS Safari GPU backing buffers
    canvas.width = 0;
    canvas.height = 0;
    previewCanvas.width = 0;
    previewCanvas.height = 0;
  }
}

export async function compressImagesSequentially(
  files: File[],
): Promise<CompressedImageResult[]> {
  const results: CompressedImageResult[] = [];
  for (const file of files) {
    results.push(await compressImageFile(file));
  }
  return results;
}
