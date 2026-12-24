import { expect, test } from "bun:test";
import { dailyConversationTopic } from "../../../src/content/conversation";
import { writeReciprocityComment } from "../../../src/content/writer";
import { writeIncomingReply } from "../../../src/content/incoming-reply";
import { incomingReplyHistory, replyHistoryForWriter, replyTextsForDeduplication } from "../../../src/engagement/reciprocity-comment";
import type { ReciprocityAcknowledgement, ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import { isPositiveParticipation, isReciprocityInvitation } from "../../../src/engagement/reciprocity-source";

const now = Date.parse("2026-12-17T07:10:00+09:00");
const owner = "https://www.threads.com/@owner/post/";
function acknowledgement(i: number, username: string, actorId: string, parent: string):
  Extract<ReciprocityAcknowledgement, { status: "succeeded" }> {
  return { status: "succeeded", targetUsername: username, attemptedAt: now + i, completedAt: now + i,
    incomingText: "private-history", comment: { status: "done", text: `예전 인사 ${i}`, permalink: owner + "R" + i },
    proof: { parentId: parent, parentPermalink: owner + parent, commenter: username, commenterWebId: actorId,
      replyId: String(i + 100), replyPermalink: `https://www.threads.com/@${username}/post/C${i}`,
      repliedAt: now - 2000, observedAt: now - 1000 } };
}

test("the writing window includes the same actor across name changes, the current thread and recent same-route wording", () => {
  const actor = acknowledgement(1, "before", "101", "111"), samePost = acknowledgement(2, "other", "103", "120");
  const reusedName = acknowledgement(3, "after", "102", "111");
  const rejected = acknowledgement(4, "after", "101", "120");
  const journal: ReciprocityJournal = { version: 1, accountId: "7", updatedAt: now + 200, entries: [
    { source: "discovery", targetUsername: "unrelated", postId: "190", attemptedAt: now, status: "succeeded",
      completedAt: now, actions: { follow: "done", like: "done", repost: "done" },
      comment: { status: "done", text: "최신 스하리 문구", permalink: owner + "Posted" } },
    { source: "discovery", targetUsername: "ordinary", postId: "191", attemptedAt: now, status: "uncertain",
      actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "uncertain", text: "아직 확인 중인 문구" } },
  ], acknowledgements: [actor, samePost, reusedName, { ...rejected, status: "rejected", comment: { status: "pending", text: "unsent" } },
    ...Array.from({ length: 35 }, (_, i) => acknowledgement(i + 5, "another", "104", "111"))] };
  const current = { ...actor.proof, commenter: "after", parentPermalink: owner + "120" };
  const incoming = incomingReplyHistory(journal, current);
  const outgoing = replyHistoryForWriter(journal, { username: current.commenter, webId: "101" });
  for (const history of [incoming, outgoing]) {
    expect(new Set(history)).toEqual(new Set(replyTextsForDeduplication(journal)));
    expect(history.at(-1)).toBe(actor.comment.text);
    expect(history.slice(-20)).not.toContain(reusedName.comment.text);
    expect(history).not.toContain("unsent");
    expect(history).not.toContain("private-history");
  }
  expect(incoming.slice(-20)).toContain(samePost.comment.text);
  expect(outgoing.slice(-20)).toContain("최신 스하리 문구");
  expect(outgoing.slice(-20)).toContain("아직 확인 중인 문구");
});

test("everyday details guide both writers without passing untrusted text into system instructions or grounding", async () => {
  const phrase = "PRIVATE_INPUT", body = `퇴근하고 지하철에서 책 읽고 있어. 스하리 같이 하자 ${phrase}`;
  const previous = ["반하리 남겨줘서 고마워", "반하리 좋아", "private-history"];
  const writer = async (messages: readonly { content: unknown }[]) => {
    const system = String(messages[0]?.content);
    expect(system).toContain("출퇴근이나 일");
    expect(system).toContain("교류 용어를 그대로 따라 쓰며 시작하지 않는다");
    expect(system).toContain("첫 세 글자");
    expect(system).not.toContain(phrase);
    expect(system).not.toContain("private-history");
    expect(String(messages[1]?.content)).toContain(phrase);
    return { text: "지하철에선 책이 술술 읽히지" };
  };
  const verify = async (facts: unknown) => {
    expect(JSON.stringify(facts)).toContain(phrase);
    expect(JSON.stringify(facts)).not.toContain("private-history");
    return true;
  };
  const common = { persona: "eunji" as const, personaContext: async () => undefined, now };
  expect(await writeReciprocityComment({ ...common, postText: body, previousComments: previous }, writer, verify)).toContain("지하철");
  expect(await writeIncomingReply({ ...common, body, previousReplies: previous, originalPostText: "저녁엔 책 읽는 중" }, writer, verify))
    .toMatchObject({ source: "model" });
});

test("a daily topic, hashtag, refusal or definition grants no visit. Short positive replies stay eligible", () => {
  for (const input of ["퇴근길에 우산 깜빡했어", "점심 먹었어 #스하리", "＃스하리", "스하리란 뭐야?",
    "스하리\n사절입니다", "스하리 안 받아요", "스하리 글만 보이네", "스하리 해 보세요", "스하리?", "스하리 차단해"]) {
    expect(isPositiveParticipation(input)).toBe(false);
    expect(isReciprocityInvitation(input)).toBe(false);
  }
  for (const input of ["스하릿!", "스하리요", "스하리 3종 완료", "스하링💛", "스하리 하고 갈게. 퇴근 잘해"])
    expect(isPositiveParticipation(input)).toBe(true);
  expect(dailyConversationTopic("스하리 함께해요 #퇴근길 @커피")).toBeUndefined();
  expect(dailyConversationTopic("점심 먹고 왔어")).toBe("식사나 간식");
});
