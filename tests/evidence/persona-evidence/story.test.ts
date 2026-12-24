import { expect, test } from "bun:test";
import { PERSONAS } from "../../../src/config/personas";
import { readPersonaGenerationContext } from "../../../src/content/persona-generation-context";
import { writeStory } from "../../../src/content/story";
import { inputFixture, NOW } from "./input-fixture";

const fictional = "점심 종이 울렸는데 식당 앞에 나 혼자였어. 지각인 줄 알고 뛰었거든.\n\n주방에서 타이머 꺼내러 나온 분이 나보고 앞치마부터 건네더라.";
const archived = "그때 녹색 우체통 옆에서 열쇠를 떨어뜨린 줄 알고 바닥만 봤거든. 그런데 손에 쥔 걸 보고 둘이서 한참 웃었어 ㅋㅋ";
async function archive() {
  const f = await inputFixture();
  const read = (input: Parameters<typeof readPersonaGenerationContext>[0]) => readPersonaGenerationContext(input, f.cli);
  const row = { source: "threads-native-api", id: "private-original-id", revisionId: "v1", authorId: "222",
    kind: "owned-text", classification: "original", origin: "unknown", text: archived, authoredAt: NOW, observedAt: NOW } as const;
  return { f, row, read };
}

test("an earlier own story supplies its narrative rhythm without transmitting private text or identifiers", async () => {
  const { f, row, read } = await archive();
  await f.store.commit({ account: f.authority.account, sources: [row] });
  const result = await writeStory({ topic: "점심시간" }, { personaContext: read, complete: async (messages) => {
    const packet = JSON.stringify(messages);
    expect(packet).not.toMatch(/우체통|열쇠|private-original-id/);
    const payload = JSON.parse(String(messages[1]?.content));
    expect(payload.archiveStyle[0]).toMatchObject({ beats: expect.arrayContaining(["나중에 전제를 뒤집는 오해"]), laughs: true });
    return { main: fictional };
  } });
  expect(result).toEqual({ main: fictional, inspiration: "archive" });
});

test("quotes, replies, generated stories and invitations cannot turn persona-only fiction into archive-inspired copy", async () => {
  const { f, row, read } = await archive();
  await f.store.commit({ account: f.authority.account, sources: [
    { ...row, classification: "quote", id: "quote" }, { ...row, classification: "reply", id: "reply" },
    { ...row, origin: "generated", id: "generated" }, { ...row, id: "invitation", text: archived + " 스하리 해!" },
  ] });
  expect(await writeStory({}, { personaContext: read, complete: async () => ({ main: fictional }) }))
    .toEqual({ main: fictional, inspiration: "persona" });
});

test.each([undefined, "중고 거래"])("only the configured voice goes to the model when the topic is %s", async topic => {
  const { communityVoice, profile, life } = PERSONAS.eunji;
  const requests: string[] = [];
  const result = await writeStory(topic === undefined ? {} : { topic }, {
    personaContext: async () => undefined,
    complete: async messages => {
      requests.push(JSON.stringify(messages));
      return { main: fictional };
    },
  });
  expect(result.inspiration).toBe("persona");
  expect(requests).toHaveLength(1);
  const packet = requests[0]!;
  expect(packet).toContain(communityVoice);
  expect(packet).not.toContain(profile);
  for (const alias of PERSONAS.eunji.aliases ?? []) expect(packet).not.toContain(alias);
  if (PERSONAS.eunji.weatherArea) expect(packet).not.toContain(PERSONAS.eunji.weatherArea);
  for (const detail of life) expect(packet).not.toContain(detail.text);
});

test("copying a passage with changed punctuation or returning an ad triggers a fresh story", async () => {
  const { f, row, read } = await archive();
  await f.store.commit({ account: f.authority.account, sources: [row] });
  const responses = [
    { main: fictional + "\n열쇠를. 떨어뜨린 줄... 알고 바닥만 봤거든 그런데 손에 쥔 걸!" },
    { main: fictional + " https://example.com" }, { main: fictional },
  ];
  const result = await writeStory({}, { personaContext: read, complete: async () => {
    const response = responses.shift();
    if (!response) throw new Error("unexpected request");
    return response;
  } });
  expect(result.main).toBe(fictional);
  expect(responses).toHaveLength(0);
});

test("a story described by recent topics or copied from reference material is rewritten with a fresh incident", async () => {
  const recent = "택배 맡아주러 나갔다가 이웃집 이삿짐까지 들고 올라갔던 날";
  const source = { title: "우산 바뀐 날", excerpt: "비가 그친 줄 알고 우산을 접었는데 옆 사람이 내 우산 아래 서 있었어.", id: "omit-source-id" };
  const replies = [recent + " 진짜 힘들었어.", source.excerpt, fictional];
  const result = await writeStory({ recentTopics: [recent], inspiration: [source] }, {
    personaContext: async () => undefined,
    complete: async messages => {
      const packet = JSON.parse(String(messages[1]?.content));
      expect(packet.recentTopics).toEqual([recent]);
      expect(packet.inspiration).toEqual([{ title: source.title, excerpt: source.excerpt }]);
      const main = replies.shift();
      if (main === undefined) throw new Error("unexpected request");
      return { main };
    },
  });
  expect(result.main).toBe(fictional);
});

test("cancelling the story deadline stops generation after the persona read", async () => {
  const deadline = new AbortController();
  const error = new Error("episode deadline");
  await expect(writeStory({}, {
    signal: deadline.signal,
    personaContext: async ({ signal }) => {
      expect(signal).toBe(deadline.signal);
      deadline.abort(error);
      return undefined;
    },
    complete: async () => { throw new Error("unexpected model request"); },
  })).rejects.toThrow("episode deadline");
});

test("repeated over-limit output never becomes a draft and an invalid topic never starts generation", async () => {
  const ports = { personaContext: async () => undefined, complete: async () => ({ main: fictional.repeat(20) }) };
  await expect(writeStory({}, ports)).rejects.toThrow("invalid_story");
  await expect(writeStory({ topic: "주제\n" }, ports)).rejects.toThrow("invalid_topic");
});
