import { expect, test } from "bun:test";
import { generateCardNews } from "../../../src/content/card-news";
import { CARD_IMAGE_SIZE, renderCardImage } from "../../../src/content/card-news-image";
import { BACKGROUND, COPY, cardClock, cpaImageResponse, requestedPrompt } from "./fixture";

const photo = {
  apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
};
function expectPhotoConstraint(prompt: string): void {
  expect(prompt).toContain("Photo-only, text-free image:");
  expect(prompt).toContain("pseudo-writing, garbled glyphs");
  expect(prompt).toContain("Turn labels and packaging away");
  expect(prompt).not.toContain("Negative-space zone:");
  expect(prompt).not.toContain("central horizontal 16:9 crop");
}

function expectProviderRequest(body: string, model: string | undefined): void {
  const request = JSON.parse(body);
  if (model === undefined) {
    expect(request.generationConfig.imageConfig).toEqual({ aspectRatio: "3:4", imageSize: "2K" });
    expect(request.generationConfig.candidateCount).toBe(1);
    expect(request.contents[0].parts).toHaveLength(1);
  } else {
    expect(request).toMatchObject({ model, size: CARD_IMAGE_SIZE, quality: "high", n: 1, output_format: "png" });
    const [width, height] = request.size.split("x").map(Number);
    expect(width / height).toBe(4 / 5);
    expect(request.generationConfig).toBeUndefined();
  }
  expectPhotoConstraint(requestedPrompt(body));
}

function expectSourceComposition(prompt: string): void {
  expect(prompt).toContain("Photo-only, text-free composition.");
  expect(prompt).toContain("central landscape 5:4 crop");
  expect(prompt).toContain("identifying parts fully visible");
  expect(prompt).toContain("headlines and captions are composed separately outside");
  expect(prompt).toContain("recognizable at phone size");
  expect(prompt).toContain("neutral white balance");
}

test.each([undefined, "gpt-image-2.5"])("both providers preserve source prompts and request their declared canvas: %s", async model => {
  let requests = 0;
  const result = await renderCardImage({
    scene: "card-news:fixture:1", prompt: "Required focal subject and props: a cable holder on a desk.",
    ...(model === undefined ? {} : { model }),
  }, {
    ...photo,
    fetch: async (_url, init) => {
      requests++;
      const prompt = requestedPrompt(init.body);
      expect(prompt).toStartWith("Required focal subject and props: a cable holder on a desk.");
      expectProviderRequest(init.body, model);
      expect(prompt).not.toContain("central landscape 5:4 crop");
      expect(prompt).not.toContain("neutral white balance");
      return cpaImageResponse(0);
    },
  });
  expect(requests).toBe(1);
  expect(result.status).toBe("ok");
});

test.each([undefined, "gpt-image-2.5"])("source framing reaches cover and inner requests with the provider canvas: %s", async model => {
  const prompts: string[] = [];
  await generateCardNews({ apiKey: "fixture", fontPath: "/unused", mode: "tips", ...(model === undefined ? {} : { imageModel: model }) }, [], {
    timing: cardClock(), backgroundProgress() {}, backgroundError() {},
    complete: async () => COPY,
    judgeBackground: async () => ({ relevant: true }), detectText: async () => "clear",
    render: async (_copy, backgrounds) => backgrounds.map(bytes => new Uint8Array(bytes!)),
    photo: {
      ...photo,
      fetch: async (_url, init) => {
        expectProviderRequest(init.body, model);
        prompts.push(requestedPrompt(init.body));
        return cpaImageResponse(prompts.length - 1);
      },
    },
  });
  expect(prompts).toHaveLength(COPY.slides.length);
  for (const [index, prompt] of prompts.entries()) {
    expectSourceComposition(prompt);
    expect(prompt).toContain(`Required focal subject and props: ${COPY.slides[index]!.visualSubject}`);
    expect(prompt.match(/Photo-only, text-free composition\./gu)).toHaveLength(1);
    expect(prompt).not.toContain("no busy detail behind the overlaid headline");
  }
});

test.each([undefined, "gpt-image-2.5"])("literal retries retain source framing and request constraints: %s", async model => {
  const prompts: string[] = [];
  let literal = false;
  await generateCardNews({ apiKey: "fixture", fontPath: "/unused", mode: "tips", ...(model === undefined ? {} : { imageModel: model }) }, [], {
    timing: cardClock(), backgroundProgress() {}, backgroundError() {},
    complete: async () => COPY, detectText: async () => "clear",
    judgeBackground: async messages => {
      const content = messages[1]!.content as readonly { type: string; text: string }[];
      const title = JSON.parse(content[0]!.text).slide.title;
      return { relevant: title !== COPY.slides[0]!.title || literal };
    },
    render: async (_copy, backgrounds) => backgrounds.map(bytes => new Uint8Array(bytes!)),
    photo: {
      ...photo,
      fetch: async (_url, init) => {
        expectProviderRequest(init.body, model);
        const prompt = requestedPrompt(init.body);
        expectSourceComposition(prompt);
        literal = prompt.startsWith("Create a plain, literal photograph");
        prompts.push(prompt);
        return cpaImageResponse(prompts.length - 1);
      },
    },
  });
  expect(prompts.filter(prompt => prompt.startsWith("Create a plain, literal photograph"))).toHaveLength(1);
});
