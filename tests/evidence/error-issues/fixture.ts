import type { GithubComment, GithubIssue, GithubPort } from "../../../src/runtime/error-issues";
import type { FixPull } from "../../../src/runtime/error-issues-autofix";

export const START = Date.parse("2026-11-17T00:00:00.000Z");
export function fakeGithub() {
  const state = { now: START, issues: [] as GithubIssue[], comments: new Map<number, GithubComment[]>(),
    refs: [] as { ref: string }[], pulls: [] as FixPull[],
    calls: [] as { method: string; path: string; payload: unknown }[] };
  let nextComment = 1;
  const port: GithubPort = { async request<T>(method: string, path: string, payload?: unknown): Promise<T> {
    state.calls.push({ method, path, payload });
    const url = new URL(`https://fixture.invalid${path}`), p = url.pathname;
    const page = <R>(rows: R[]) => rows.slice((Number(url.searchParams.get("page") ?? 1) - 1) * 100, Number(url.searchParams.get("page") ?? 1) * 100);
    const body = payload as Record<string, unknown> | undefined;
    let value: unknown;
    if (method === "GET" && p === "/search/issues") value = { total_count: 0, items: [] }; // Deliberately lagging index.
    else if (method === "GET" && p === "/issues") value = page(state.issues
      .filter(i => (url.searchParams.get("state") === "all" || i.state === url.searchParams.get("state")) &&
        (!url.searchParams.has("labels") || i.labels.some(label => label.name === url.searchParams.get("labels"))))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number));
    else if (method === "GET" && p.startsWith("/git/matching-refs/")) value = state.refs.filter(ref =>
      ref.ref.startsWith(`refs/${p.slice("/git/matching-refs/".length)}`));
    else if (method === "GET" && p === "/git/ref/heads/main") value = { object: { sha: "a".repeat(40) } };
    else if (method === "POST" && p === "/git/refs") {
      if (state.refs.some(ref => ref.ref === body?.["ref"])) throw new Error("github_http_422");
      const ref = { ref: String(body?.["ref"]) }; state.refs.push(ref); value = ref;
    }
    else if (method === "GET" && p === "/pulls") value = page(state.pulls.filter(pull =>
      url.searchParams.get("state") === "all" || (pull.state ?? "open") === url.searchParams.get("state")));
    else if (method === "POST" && p === "/issues") {
      const issue: GithubIssue = { number: Math.max(0, ...state.issues.map(i => i.number)) + 1, state: "open",
        body: String(body?.["body"]), title: String(body?.["title"]), created_at: new Date(state.now).toISOString(), closed_at: null,
        labels: (body?.["labels"] as string[] ?? []).map(name => ({ name })), user: { login: "health-bot" } };
      state.issues.push(issue); value = issue;
    } else if (/^\/issues\/comments\/\d+$/.test(p) && method === "PATCH") {
      const comment = [...state.comments.values()].flat().find(c => c.id === Number(p.split("/").at(-1)));
      if (!comment) throw new Error("missing comment");
      comment.body = String(body?.["body"]); value = comment;
    } else {
      const number = Number(p.split("/")[2]), issue = state.issues.find(i => i.number === number);
      if (!issue) throw new Error("missing issue");
      if (method === "GET" && p === `/issues/${number}`) value = issue;
      else if (method === "GET" && p === `/issues/${number}/comments`) value = page(state.comments.get(number) ?? []);
      else if (method === "POST" && p === `/issues/${number}/comments`) {
        const comment = { id: nextComment++, body: String(body?.["body"]), created_at: new Date(state.now).toISOString() };
        const rows = state.comments.get(number) ?? []; rows.push(comment); state.comments.set(number, rows); value = comment;
      } else if (method === "POST" && p === `/issues/${number}/labels`) {
        issue.labels = [...new Set([...issue.labels.map(l => l.name), ...body?.["labels"] as string[]])].map(name => ({ name })); value = issue.labels;
      } else if (method === "PATCH" && p === `/issues/${number}`) {
        issue.state = body?.["state"] as GithubIssue["state"];
        issue.closed_at = issue.state === "closed" ? new Date(state.now).toISOString() : null;
        value = issue;
      } else throw new Error(`unexpected fake request ${method} ${path}`);
    }
    return structuredClone(value) as T;
  } };
  return { state, port };
}
