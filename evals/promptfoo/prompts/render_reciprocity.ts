import { writeReciprocityComment, type Message } from "../../../src/content/writer";

class CapturedMessages extends Error {
  constructor(readonly messages: Message[]) {
    super("captured");
  }
}

const raw = await new Response(Bun.stdin.stream()).text();
const vars = JSON.parse(raw) as {
  postText: string;
  phase?: "before-actions" | "after-actions";
  previousCommentsJson?: string;
};

const previousComments: string[] = vars.previousCommentsJson
  ? (JSON.parse(vars.previousCommentsJson) as string[])
  : [];

const emptyContext = async () => ({
  source: "none" as const,
  ownerPosts: [],
  imageContexts: [],
  facts: [],
  selectedIds: [],
});

try {
  await writeReciprocityComment(
    {
      postText: vars.postText,
      persona: "eunji",
      previousComments,
      phase: vars.phase ?? "after-actions",
      personaContext: emptyContext as never,
      now: Date.UTC(2026, 11, 5, 12, 0, 0),
    },
    async (messages) => {
      throw new CapturedMessages(messages);
    },
  );
  process.exit(1);
} catch (err) {
  if (!(err instanceof CapturedMessages)) throw err;
  const parts = err.messages.map((m) => {
    const body = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    return `[${m.role.toUpperCase()}]\n${body}`;
  });
  process.stdout.write(
    `${parts.join("\n\n")}\n\n` +
      '위 규칙에 맞는 순수 JSON 객체 하나(`{"text": "..."}`)만 출력하고, 마크다운 코드펜스나 부가 설명은 쓰지 마.',
  );
}
