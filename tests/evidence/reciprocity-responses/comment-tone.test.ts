import { expect, spyOn, test } from "bun:test";
import { InvalidChatOutput } from "../../../src/content/chat-schema";
import { ReciprocityCommentError, writeReciprocityComment } from "../../../src/content/writer";
import type { Message } from "../../../src/content/writer";
import { getPersona, speakerIdentity } from "../../../src/config/personas";

const SATURDAY = Date.UTC(2026, 10, 14, 5, 5);
const accepted = async () => true;

test.each(["eunji", "jieun"] as const)("proactive comments receive selected identity and action state: %s", async id => {
  let supplied: Message[] = [];
  const post = "은지야 스하리 같이 하자";
  await writeReciprocityComment({ postText: post, persona: id, previousComments: [], phase: "before-actions", now: SATURDAY }, async messages => {
    supplied = messages;
    return { text: "스하리 같이 가자" };
  }, accepted);
  const persona = getPersona(id);
  const system = supplied[0]?.content, user = supplied[1]?.content;
  if (typeof system !== "string" || typeof user !== "string") throw new TypeError("Expected text-only request");
  expect(JSON.parse(system).speaker).toEqual(speakerIdentity(persona));
  expect(JSON.parse(user)).toEqual({
    actionState: { phase: "before-actions", followConfirmed: false, likeConfirmed: false, repostConfirmed: false },
    today: { date: "2026-11-14", weekday: "토요일", timeKst: "14:05" }, post, previous: [],
  });
  if (id === "eunji") expect(persona.profile).toContain("직장인");
});

test("both conversation routes receive the selected persona's authored background independently of message wording", async () => {
  const { writeIncomingReply } = await import("../../../src/content/incoming-reply");
  for (const id of ["eunji", "jieun"] as const) {
    const expected = getPersona(id).life?.map(detail => detail.text);
    const contexts: (readonly string[] | undefined)[] = [];
    const capture = async (messages: Message[]) => {
      contexts.push(JSON.parse(String(messages[0]?.content)).speaker.life);
      return { text: "그럴 때 있지" };
    };
    await writeIncomingReply({ body: "너도 그래?", originalPostText: "결말부터 보는 편", persona: id }, capture, accepted);
    await writeReciprocityComment({ postText: "기어이 지나쳤네 ㅋㅋ 스하리", persona: id, previousComments: [] }, capture, accepted);
    expect(contexts).toEqual([expected, expected]);
  }
});

const write = (output: string) => writeReciprocityComment({ postText: "스하리 가자 🥹 흔적만 남겨", persona: "eunji",
  previousComments: [], phase: "before-actions" }, async () => ({ text: output }), accepted);

test("a generated comment that names 스하리 is kept as written, including an emoji that matches the post", async () => {
  expect(await write("스하리 왔어요 🥹 같이 가요")).toBe("스하리 왔어요 🥹 같이 가요");
});

test.each(["스하리 #교류", "여기 봐 https://example.invalid", "스하리 ".repeat(20).trim()])(
  "an output with a link, hashtag or longer than sixty characters is rejected: %p", async output => {
    await expect(write(output)).rejects.toBeInstanceOf(ReciprocityCommentError);
  });

test("a malformed reply is logged with the parse reason and the start of the model's own text", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await expect(writeReciprocityComment({ postText: "스하리 같이 하자", persona: "eunji", previousComments: [], phase: "before-actions" },
      async () => { throw new InvalidChatOutput("invalid_json", "좋아요 {\"text\""); })).rejects.toMatchObject({ reason: "invalid_comment" });
    const rows = logged.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(rows).toEqual([1, 2].map(attempt =>
      ({ event: "comment_rejected", reason: "invalid_output", attempt, output: "invalid_json", sample: "좋아요 {\"text\"" })));
  } finally { logged.mockRestore(); }
});

test("a rejected reply is written once more with the reason named, and the second one is used", async () => {
  const requests: Message[][] = [];
  const outputs = ["스하리 ".repeat(20).trim(), "스하리 같이 가자"];
  expect(await writeReciprocityComment({ postText: "스하리 같이 하자", persona: "eunji", previousComments: [], phase: "before-actions" },
    async messages => { requests.push(messages); return { text: outputs[requests.length - 1]! }; }, accepted)).toBe("스하리 같이 가자");
  expect(requests).toHaveLength(2);
  expect(String(requests[1]!.at(-1)!.content)).toContain("60자");
});

test.each([
  ["퇴근하고 책 이야기 나눌 스친 스하리 하자", "퇴근 후엔 어떤 책 읽어?"],
  ["오늘도 스하리 같이 하자 🥹", "천천히 서로 알아가자 🥹"],
  ["쿠팡 배송 상자 치우다 하루 끝났네 스하리", "쿠팡 상자는 금방 쌓이더라"],
  ["파트너스 정산일 확인했어 스하리", "파트너스 정산일 확인했구나"],
  ["이체 수수료 아까워 스하리", "수수료는 작은 돈도 아깝지"],
  ["내일이면 금요일인 줄 착각했네 스하리", "내일 금요일이라 착각했구나"],
])("a contextual answer needs no exchange word: %s", async (postText, output) => {
  const checked: string[] = [];
  expect(await writeReciprocityComment({ postText, persona: "eunji", previousComments: [], phase: "before-actions", now: SATURDAY },
    async () => ({ text: output }), async facts => { checked.push(facts.reply); return true; })).toBe(output);
  expect(checked).toEqual([output]);
});

test.each([true, false])("a reply rejected for its unsupported experience is rewritten only once (rewrite grounded: %s)", async grounded => {
  const postText = "지하철 놓쳤어 ㅋㅋ 스하리", invented = "나도 아까 같은 칸에 있었어", quip = "기다리는 시간은 왜 이렇게 길까 ㅋㅋ";
  const generated = [invented, grounded ? quip : invented];
  const checked: string[] = [];
  const signal = AbortSignal.timeout(5_000);
  const result = writeReciprocityComment({ postText, persona: "eunji", previousComments: ["커피가 식었네"], phase: "before-actions", signal },
    async (_messages, options) => {
      expect(options.signal).toBe(signal);
      const text = generated.shift();
      if (text === undefined) throw new Error("exceeded rewrite limit");
      return { text };
    }, async (facts, deadline) => {
      expect(deadline).toBe(signal);
      expect(facts.original).toBe(postText);
      expect(facts.actionState?.followConfirmed).toBe(false);
      expect(JSON.stringify(facts)).not.toContain("커피가 식었네");
      checked.push(facts.reply);
      return facts.reply === quip;
    });
  if (grounded) expect(await result).toBe(quip);
  else await expect(result).rejects.toMatchObject({ reason: "invalid_comment" });
  expect(checked).toEqual([invented, grounded ? quip : invented]);
});

const dayComment = (postText: string, output: string) => writeReciprocityComment({ postText, persona: "eunji",
  previousComments: [], phase: "before-actions", now: SATURDAY }, async () => ({ text: output }), accepted);

test("the independent verifier can reject a weekday claim on both writing attempts", async () => {
  const checked: string[] = [];
  await expect(writeReciprocityComment({ postText: "스하리 가자", persona: "eunji", previousComments: [], now: SATURDAY },
    async () => ({ text: "금요일이라 힘내요" }), async facts => { checked.push(facts.reply); return false; }))
    .rejects.toMatchObject({ reason: "invalid_comment" });
  expect(checked).toEqual(["금요일이라 힘내요", "금요일이라 힘내요"]);
});

test.each([
  ["금요일 스하리 가자", "금요일 잘 보내요"],
  ["스하리 가자", "토요일이라 좋아요"],
  ["스하리 가자", "월요일 오기 전에 푹 쉬어요"],
])("a weekday named by the post, today or a coming day is allowed: %s", async (postText, output) => {
  expect(await dayComment(postText, output)).toBe(output);
});

test.each(["반하리!", "좋아!"])("normalized duplicate output is rejected even for short replies: %s", async output => {
  await expect(writeReciprocityComment({ postText: "스하리 같이 하자", persona: "eunji",
    previousComments: [output.replace("!", "")], phase: "before-actions" }, async () => ({ text: output })))
    .rejects.toMatchObject({ reason: "duplicate_comment" });
});
