import type { CardCopy } from "../../../src/content/card-news";
import { deflateSync } from "node:zlib";

export const FONT = process.env.SNS_CARD_TEST_FONT ?? "/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf";

export const COPY: CardCopy = {
  topic: "desk-cables", caption: "책상 위 케이블 얘기야.\n자주 쓰는 선부터 정리해 봐.\n케이블은 어떻게 정리해?",
  slides: [
    { visualSubject: "케이블이 놓인 작업 책상", role: "cover", act: "기", title: "엉킨 케이블\n뭐부터 바꿀까요?", subtitle: "자주 쓰는 선부터 자리 잡기", body: "", highlight: "케이블" },
    { visualSubject: "충전선 분류 보관 상자", role: "tip", act: "승", title: "쓰는 선부터 골라요", body: "매일 쓰는 선과 보관할 선을 나눠요. 안 쓰는 선은 별도 상자에 넣어 둬요.", highlight: "매일 쓰는 선" },
    { visualSubject: "책상 끝 케이블 고정 홀더", role: "tip", act: "승", title: "끝부분 자리를 정해요", body: "충전선 끝은 손이 닿기 쉬운 자리에 둬요. 바닥에 떨어질 때마다 찾지 않아도 되게요.", highlight: "손이 닿기 쉬운 자리" },
    { visualSubject: "기기 뒤 느슨하게 모은 케이블", role: "tip", act: "전", title: "여유 길이는 느슨하게", body: "남는 선은 느슨하게 모아요. 움직이는 기기의 선은 당겨지지 않게 여유를 남겨요.", highlight: "느슨하게" },
    { visualSubject: "충전 거치대에 정돈된 케이블", role: "closing", act: "결", title: "한 가닥부터 자리 잡기", body: "", highlight: "한 가닥", cta: "케이블은 어떻게 정리하세요?" },
  ],
};
// Local neutral placeholder, never represented as Flow output.
export const BACKGROUND = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

/** Deterministically different geometric placeholders; never live photos or provider quality evidence. */
export function syntheticBackground(variant = 0): Uint8Array {
  const width = 480, height = 640, raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const cell = Math.floor(x * 8 / width) + 8 * Math.floor(y * 8 / height);
    let seed = Math.imul(cell + 1, 0x45d9f3b) ^ Math.imul(variant + 1, 0x27d4eb2d);
    seed = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
    const light = 40 + ((seed >>> 24) % 180);
    const palette = [[1, .8, .6], [.7, 1, .9], [.8, .7, 1], [1, .7, .8], [.7, .85, 1], [.9, 1, .65]][variant % 6]!;
    const rgb = palette.map(channel => Math.round(light * channel));
    const at = y * (width * 3 + 1) + 1 + x * 3;
    for (let channel = 0; channel < 3; channel++) raw[at + channel] = rgb[channel]!;
  }
  const chunk = (type: string, bytes: Uint8Array): Buffer => {
    const payload = Buffer.concat([Buffer.from(type), bytes]), length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length); crc.writeUInt32BE(Bun.hash.crc32(payload));
    return Buffer.concat([length, payload, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]);
}

/** One image in both wire shapes: OpenAI `data` for GPT models and Gemini `candidates` for the native Gemini and Flow models. */
export function cpaImageResponse(index: number, bytes: Uint8Array = syntheticBackground(index), mime = "image/png"): Response {
  const data = Buffer.from(bytes).toString("base64");
  return Response.json({ data: [{ b64_json: data }], output_format: mime.slice(6),
    candidates: [{ content: { parts: [{ inlineData: { mimeType: mime, data } }] } }] });
}
/** The prompt text of either image request shape. */
export function requestedPrompt(body: string): string {
  const parsed = JSON.parse(body);
  return parsed.prompt ?? parsed.contents[0].parts[0].text;
}

/** Logical time only: neither pacing nor retry tests sleep in real time. */
export function cardClock(start = Date.parse("2026-11-12T08:00:00Z")) {
  let current = start;
  const waits: number[] = [];
  return {
    waits, now: () => current, advance: (milliseconds: number) => { current += milliseconds; },
    delay: async (milliseconds: number) => { waits.push(milliseconds); current += milliseconds; },
  };
}
