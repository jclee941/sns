import { inflateSync } from "node:zlib";

/** A 63-bit luminance DCT hash (DC omitted). Distances 0–9 are too similar. */
export const CARD_PHASH_MIN_DISTANCE = 10;
const SIZE = 32, CHANNELS = 4, STRIDE = SIZE * CHANNELS;
const COSINES = Array.from({ length: 8 }, (_, frequency) =>
  Array.from({ length: SIZE }, (_, position) => Math.cos((2 * position + 1) * frequency * Math.PI / (2 * SIZE))));

/** Bun exposes encoded output, so decode only its own fixed 32×32, 8-bit RGBA PNG.
 * Arbitrary provider formats/EXIF/size limits are handled by Bun before this small, bounded step. */
export async function inspectCardImage(bytes: Uint8Array): Promise<{ hash: bigint; deviation: number; detail: number; lowDetail: boolean }> {
  const png = Buffer.from(await new Bun.Image(bytes, { maxPixels: 16_777_216 })
    .resize(SIZE, SIZE, { fit: "fill" }).png().bytes());
  if (png.readUInt32BE(16) !== SIZE || png.readUInt32BE(20) !== SIZE || png[24] !== 8 || png[25] !== 6 || png[28] !== 0)
    throw new Error("card_hash_image_format");
  const chunks: Buffer[] = [];
  for (let at = 8; at + 12 <= png.length;) {
    const length = png.readUInt32BE(at), type = png.toString("ascii", at + 4, at + 8);
    if (at + length + 12 > png.length) throw new Error("card_hash_image_format");
    if (type === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: SIZE * (STRIDE + 1) });
  if (raw.length !== SIZE * (STRIDE + 1)) throw new Error("card_hash_image_format");
  const pixels = new Uint8Array(SIZE * STRIDE);
  for (let y = 0; y < SIZE; y++) {
    const filter = raw[y * (STRIDE + 1)]!;
    if (filter > 4) throw new Error("card_hash_image_format");
    for (let x = 0; x < STRIDE; x++) {
      const at = y * STRIDE + x, left = x >= CHANNELS ? pixels[at - CHANNELS]! : 0;
      const above = y > 0 ? pixels[at - STRIDE]! : 0, upperLeft = y > 0 && x >= CHANNELS ? pixels[at - STRIDE - CHANNELS]! : 0;
      const prediction = left + above - upperLeft;
      const a = Math.abs(prediction - left), b = Math.abs(prediction - above), c = Math.abs(prediction - upperLeft);
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above :
        filter === 3 ? Math.floor((left + above) / 2) : a <= b && a <= c ? left : b <= c ? above : upperLeft;
      pixels[at] = (raw[y * (STRIDE + 1) + x + 1]! + predictor) & 255;
    }
  }
  const luminance = Array.from({ length: SIZE * SIZE }, (_, index) => {
    const at = index * CHANNELS, alpha = pixels[at + 3]! / 255;
    return (0.299 * pixels[at]! + 0.587 * pixels[at + 1]! + 0.114 * pixels[at + 2]!) * alpha + 255 * (1 - alpha);
  });
  const coefficients: number[] = [];
  for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) {
    if (u === 0 && v === 0) continue;
    let sum = 0;
    for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++)
      sum += luminance[y * SIZE + x]! * COSINES[u]![x]! * COSINES[v]![y]!;
    coefficients.push(Math.abs(sum) < 1e-6 ? 0 : sum);
  }
  const median = [...coefficients].sort((a, b) => a - b)[31]!;
  const hash = coefficients.reduce((hash, coefficient, index) => coefficient > median ? hash | (1n << BigInt(index)) : hash, 0n);
  const mean = luminance.reduce((sum, value) => sum + value, 0) / luminance.length;
  const deviation = Math.sqrt(luminance.reduce((sum, value) => sum + (value - mean) ** 2, 0) / luminance.length);
  let energy = 0;
  for (let y = 1; y < SIZE - 1; y++) for (let x = 1; x < SIZE - 1; x++) {
    const at = y * SIZE + x;
    const laplacian = 4 * luminance[at]! - luminance[at - 1]! - luminance[at + 1]! -
      luminance[at - SIZE]! - luminance[at + SIZE]!;
    energy += laplacian ** 2;
  }
  const detail = Math.sqrt(energy / (SIZE - 2) ** 2);
  return { hash, deviation, detail, lowDetail: deviation < 5 || detail < 1.5 };
}

export async function imagePerceptualHash(bytes: Uint8Array): Promise<bigint> {
  return (await inspectCardImage(bytes)).hash;
}

/** OCR is deliberately conservative: confident words, not single-character texture guesses. */
export function hasVisibleCardText(tsv: string): boolean {
  return tsv.split("\n").some(line => {
    const fields = line.split("\t"), text = fields.slice(11).join("\t").trim();
    return fields[0] === "5" && Number(fields[10]) >= 80 && (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 3;
  });
}

/** Optional installed English OCR catches readable lettering/text logos, not every language or symbol-only logo. */
export async function detectCardImageText(bytes: Uint8Array, timeoutMs: number): Promise<"text" | "clear" | "unavailable"> {
  const executable = Bun.which("tesseract");
  if (executable === null) return "unavailable";
  try {
    const image = await new Bun.Image(bytes).resize(1280, 1280, { fit: "inside" }).png().bytes();
    const child = Bun.spawn([executable, "stdin", "stdout", "-l", "eng", "--psm", "11", "tsv"], {
      env: process.env, stdin: new Blob([new Uint8Array(image)]), stdout: "pipe", stderr: "ignore",
      timeout: Math.max(1, Math.min(10_000, timeoutMs)),
    });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 ? hasVisibleCardText(text) ? "text" : "clear" : "unavailable";
  } catch { return "unavailable"; }
}

export function perceptualDistance(a: bigint, b: bigint): number {
  let bits = a ^ b, distance = 0;
  while (bits !== 0n) { bits &= bits - 1n; distance++; }
  return distance;
}
