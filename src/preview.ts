import sharp from "sharp";
import { decodeOriented, detailResponse } from "./metrics.ts";

function bestSquareTop(raw: Awaited<ReturnType<typeof decodeOriented>>): number {
  const side = Math.min(raw.width, raw.height);
  const maxTop = raw.height - side;
  if (maxTop <= 0) return 0;
  const tops = [...new Set([0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(maxTop * f)))];
  const ch = raw.channels;
  let bestTop = 0;
  let best = -1;
  for (const top of tops) {
    const y = new Float32Array(side * side);
    for (let row = 0; row < side; row++) {
      const srcRow = (top + row) * raw.width * ch;
      for (let x = 0; x < side; x++) {
        const p = srcRow + x * ch;
        y[row * side + x] = ch === 1 ? raw.data[p] : 0.299 * raw.data[p] + 0.587 * raw.data[p + 1] + 0.114 * raw.data[p + 2];
      }
    }
    const d = detailResponse(y, side, side);
    if (d > best) {
      best = d;
      bestTop = top;
    }
  }
  return bestTop;
}

/** Crop the most textured square of an image and write a small JPEG preview. */
export async function writePreview(buffer: Buffer, dest: string, size = 420): Promise<void> {
  const raw = await decodeOriented(buffer);
  const side = Math.min(raw.width, raw.height);
  const top = bestSquareTop(raw);
  await sharp(buffer, { limitInputPixels: 1_000_000_000 })
    .rotate()
    .extract({ left: 0, top, width: side, height: side })
    .resize(size, size, { fit: "cover" })
    .jpeg({ quality: 86 })
    .toFile(dest);
}
