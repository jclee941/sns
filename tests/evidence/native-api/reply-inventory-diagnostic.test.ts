import { expect, spyOn, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { readNativeApiPage } from "../../../src/engagement/native-api-read-page";
import { account, connection, harness, media, now, user } from "./read-fixture";
import capture from "./inner-replies-capture.json";

const link = (p: ReturnType<typeof media>) => `https://www.threads.com/@${p.user.username}/post/${p.code}`;
const expansionQuery = "BarcelonaPostPageThreadViewSectionInlineExpansionQuery";
const outerQuery = "BarcelonaPostPageDirectRepliesRefetchQuery";
const incomplete = { status: "blocked", reason: "missing_data", detail: "native_read_reply_inventory_incomplete" } as const;
const modules = { [`${expansionQuery}.graphql`]: {
  kind: "Request", params: { name: capture.operation, id: capture.doc_id, operationKind: "query" },
  operation: { argumentDefinitions: Object.keys(capture.variables).map(name => ({ name })) },
} };
const expansion = (anchor: ReturnType<typeof media>, rows: unknown[], outerAfter: string | null = null) => {
  const captured = capture.response.data.media;
  return { data: { media: { ...captured, id: anchor.id, text_post_app_info: {
    ...captured.text_post_app_info, inline_expansion: {
      ...captured.text_post_app_info.inline_expansion,
      edges: [{ node: { posts: connection(rows) } }],
      page_info: { has_next_page: outerAfter !== null, end_cursor: outerAfter },
    },
  } } } };
};
function fixture() {
  const root = media(), child = media("65", user("300", "other"), 1), nested = media("66", user("400", "nested"), 2);
  const own = media("67", user(account.webId, account.username), 3);
  child.text_post_app_info.reply_to_author = { username: root.user.username };
  nested.text_post_app_info.reply_to_author = { username: child.user.username };
  own.text_post_app_info.reply_to_author = { username: root.user.username };
  const payload = { data: { media: { id: root.id, text_post_app_info: { direct_replies: connection(
    [{ posts: connection([child, nested], true, "initial-inner-cursor") }], false, null) } } } };
  return { root, nested, own, payload };
}
async function readPage(f: ReturnType<typeof fixture>, expansionPayloads: unknown[], withModule: boolean) {
  const h = harness({ scripts: [f.root], payloads: { [outerQuery]: [f.payload], [expansionQuery]: expansionPayloads },
    ...withModule ? { nativeModules: modules } : {} });
  const path = new URL(link(f.root)).pathname;
  await h.context.navigate(path);
  return h.context.page.evaluate(readNativeApiPage, { account, now, path, mode: "replies", completeChildren: true });
}

test("inner_unproven names association_mismatch with counts and no cursor value", async () => {
  const f = fixture();
  const page = await readPage(f, [expansion(media("99"), [f.own])], true);
  expect(page).toMatchObject({ status: "blocked", replyInventoryDiagnostic: "inner_unproven", replyInventoryDetail: {
    cause: "association_mismatch", outerPage: 0, nestedRows: 2, endCursorPresent: true, expansionAttempts: 1 } });
  expect(JSON.stringify(page)).not.toContain("initial-inner-cursor");
});

test("inner_unproven names unsupported_shape when the expansion has an outer cursor", async () => {
  const f = fixture();
  const page = await readPage(f, [expansion(f.nested, [f.own], "outer-cursor")], true);
  expect(page).toMatchObject({ status: "blocked", replyInventoryDiagnostic: "inner_unproven", replyInventoryDetail: {
    cause: "unsupported_shape", expansionAttempts: 1 } });
  expect(JSON.stringify(page)).not.toContain("outer-cursor");
});

test("inner_unproven names expansion_empty without a loaded expansion module", async () => {
  const f = fixture();
  const page = await readPage(f, [], false);
  expect(page).toMatchObject({ status: "blocked", replyInventoryDiagnostic: "inner_unproven", replyInventoryDetail: {
    cause: "expansion_empty", expansionAttempts: 1 } });
});

test("the logged event carries the cause while the returned reason stays inventory_incomplete", async () => {
  const f = fixture();
  const h = harness({ scripts: [f.root], payloads: { [outerQuery]: [f.payload], [expansionQuery]: [expansion(media("99"), [f.own])] },
    nativeModules: modules });
  const logged: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((line: unknown) => { logged.push(String(line)); });
  try {
    const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
    if (target.status !== "ok") throw new Error("Missing canonical target");
    expect(await reader.ownRepliesTo(target.value)).toEqual(incomplete);
  } finally { spy.mockRestore(); }
  const events = logged.filter(line => line.includes("native_read_reply_inventory_diagnostic")).map(line => JSON.parse(line));
  expect(events).toContainEqual({ event: "native_read_reply_inventory_diagnostic", branch: "inner_unproven",
    cause: "association_mismatch", outerPage: 0, nestedRows: 2, endCursorPresent: true, expansionAttempts: 1 });
  expect(logged.join("\n")).not.toContain("initial-inner-cursor");
});
