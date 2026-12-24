import { expect, test } from "bun:test";
import { getPersona } from "../../../src/config/personas";
import { ReciprocityInvitationError, writeReciprocityInvitation } from "../../../src/content/writer";
import { composeInvitationCaption } from "../../../src/content/invitation-caption";

const PROMISE = "늦어도 반하리는 꼭 갈게.";
const INVITATION = "스하리 할 사람? 천천히 반하리 가자";

test.each([INVITATION, `${INVITATION}\n${PROMISE}`, `${INVITATION} ${PROMISE}`])("text invitation retains one required return promise from %s", async generated => {
  const written = await writeReciprocityInvitation({ persona: "eunji", previousMains: [] }, async () => ({ main: generated }));
  expect(written.main).toBe(`${INVITATION}\n${PROMISE}`);
});

test("text invitation validates the final length including the required promise", async () => {
  const prefix = "스하리 반하리 ";
  const generated = prefix + "가".repeat(getPersona("eunji").maxNormalChars - [...prefix].length);
  await expect(writeReciprocityInvitation({ persona: "eunji", previousMains: [] }, async () => ({ main: generated })))
    .rejects.toBeInstanceOf(ReciprocityInvitationError);
});

test.each(["스하리 반하리", `스하리 반하리\n${PROMISE}`])("the required promise does not bypass an existing invitation: %s", async previous => {
  await expect(writeReciprocityInvitation({ persona: "eunji", previousMains: [previous] }, async () => ({ main: "스하리 반하리" })))
    .rejects.toMatchObject({ reason: "duplicate_invitation" });
});

test("composition preserves intentional blank-line paragraphs and keeps a canonical dedup body", () => {
  const first = "스하리 인사만 하고 끝내긴 아쉽잖아";
  const second = "반하리로 서로 할 말 하나씩 보태볼래?";
  expect(composeInvitationCaption(` ${first} \r\n\r\n ${second} \r\n${PROMISE}\r\n${PROMISE}`)).toEqual({
    body: `${first} ${second}`, main: `${first}\n\n${second}\n${PROMISE}`,
  });
});

test("paragraph formatting does not make an existing invitation new", async () => {
  await expect(writeReciprocityInvitation({
    persona: "eunji", previousMains: [`${INVITATION} 할 말 하나씩 보태자\n${PROMISE}`],
  }, async () => ({ main: `${INVITATION}\n\n할 말 하나씩 보태자` }))).rejects.toMatchObject({ reason: "duplicate_invitation" });
});
