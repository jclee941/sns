import { githubPages, ISSUE_MARKER, listErrorIssues, parseIssueFinding } from "./error-issues";
import type { GithubComment, GithubIssue, GithubPort, PublicFinding } from "./error-issues";

export const AUTOFIX_MARKER = "<!-- sns-autofix-attempt:v1 -->";
export interface FixPull { number: number; title: string; body: string | null; head: { ref: string }; state?: "open" | "closed" }
const STAGE_MEANINGS: Readonly<Record<string, string>> = {
  github_inspection_failed: "GitHub 상태를 확인하지 못함", fingerprint_reservation_failed: "같은 문제의 수정 예약에 실패함",
  model_or_transport_failed: "수정안을 만들지 못함", no_diff: "고칠 내용을 찾지 못함",
  diff_or_verification_failed: "수정안이 검사를 통과하지 못함", issue_changed_before_publication: "PR을 열기 전에 이슈가 바뀜",
  branch_or_pull_publication_failed: "브랜치나 PR을 올리지 못함", result_comment_failed: "결과 댓글을 남기지 못함",
};
/** Korean reason for the owner; the stage code stays in a machine-readable marker only. */
const stoppedComment = (stage: string): string => `${AUTOFIX_MARKER}\n<!-- sns-autofix-stage:${stage} -->\n` +
  `자동 수정 중단: ${STAGE_MEANINGS[stage] ?? "알 수 없는 단계에서 멈춤"}. 자동 재시도는 하지 않음. 워크플로 실행 기록을 확인해 주세요.`;
export const autofixBranch = (number: number): string => `autofix/issue-${number}`;
export const autofixFingerprintRef = (fingerprint: string): string => `refs/heads/autofix/fingerprint-${fingerprint}`;
export const autofixFingerprintMarker = (fingerprint: string): string => `<!-- sns-autofix-fingerprint:v1:${fingerprint} -->`;
export function autofixSkipReason(issue: GithubIssue, comments: readonly GithubComment[],
  refs: readonly { ref: string }[], pulls: readonly FixPull[], author: string, related: readonly GithubIssue[] = []): string | null {
  const finding = parseIssueFinding(issue.body ?? "");
  if (issue.state !== "open" || issue.pull_request || !author || issue.user.login !== author ||
    !issue.labels.some(label => label.name === "auto-error") || !finding) return "not_managed_issue";
  if (issue.labels.some(label => label.name === "autofix-failed" || label.name === "autofix-attempted") ||
    comments.some(comment => comment.body.includes(AUTOFIX_MARKER))) return "already_attempted";
  if (refs.some(ref => ref.ref === `refs/heads/${autofixBranch(issue.number)}`)) return "branch_exists";
  if (refs.some(ref => ref.ref === autofixFingerprintRef(finding.fingerprint))) return "fingerprint_reserved";
  const numbers = new Set([issue.number, ...related.filter(row =>
    ISSUE_MARKER.exec(row.body ?? "")?.[1] === finding.fingerprint).map(row => row.number)]);
  // Includes closed/merged PRs and old issue numbers, so reopening/recreating an issue cannot buy a second PR.
  if (pulls.some(pull => (pull.body ?? "").includes(autofixFingerprintMarker(finding.fingerprint)) ||
    [...numbers].some(number => pull.head.ref === autofixBranch(number) ||
      new RegExp(`(?:#${number}\\b|https://github\\.com/jclee941/sns/issues/${number}(?:\\b|/))`).test(`${pull.title}\n${pull.body ?? ""}`))))
    return "pull_exists";
  return null;
}

/** Scheduled discovery recovers issue events displaced while the global concurrency group was busy.
 * It only discovers unattempted work; it never retries a reserved attempt. */
export async function listAutofixIssues(github: GithubPort, author: string): Promise<number[]> {
  if (!author) return [];
  const issues = await listErrorIssues(github), pulls = await githubPages<FixPull>(github, "/pulls?state=all");
  const pending: number[] = [];
  for (const issue of issues) {
    if (autofixSkipReason(issue, [], [], pulls, author, issues)) continue;
    const finding = parseIssueFinding(issue.body!)!;
    const comments = await githubPages<GithubComment>(github, `/issues/${issue.number}/comments`);
    const refs = [
      ...await github.request<{ ref: string }[]>("GET", `/git/matching-refs/heads/${autofixBranch(issue.number)}`),
      ...await github.request<{ ref: string }[]>("GET", `/git/matching-refs/${autofixFingerprintRef(finding.fingerprint).slice(5)}`),
    ];
    if (!autofixSkipReason(issue, comments, refs, pulls, author, issues)) pending.push(issue.number);
    if (pending.length === 256) break; // GitHub's matrix limit; later discoveries retain the remaining work.
  }
  return pending;
}

/** The only model output accepted is a bounded, ordinary text diff of the supplied source files,
 * plus new regression tests. Existing tests, workflow/policy/configuration files and modes cannot change. */
export function validateFixDiff(answer: string, sources: ReadonlySet<string>, issue: number): { diff: string; paths: string[] } {
  const match = /^```(?:diff|patch)\s*\n([\s\S]*?)\n```\s*$/.exec(answer.trim());
  const diff = (match?.[1] ?? answer.trim()) + "\n";
  if (!diff.startsWith("diff --git ") || diff.length > 120_000 || diff.split("\n").length > 2000 ||
    /^(?:old mode|new mode|deleted file mode|rename |copy |GIT binary patch|Binary files)/m.test(diff) ||
    /^new file mode (?!100644$)/m.test(diff)) throw new Error("invalid_diff");
  const paths: string[] = [];
  for (const header of diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
    const path = header[1]!;
    if (path !== header[2] || !/^[a-zA-Z0-9_./-]+$/.test(path) || path.split("/").some(part => part === ".." || part === ".") ||
      !(sources.has(path) && /^src\/.*\.ts$/.test(path) ||
        new RegExp(`^tests/evidence/autofix-issue-${issue}/[a-z0-9-]+\\.test\\.ts$`).test(path))) throw new Error("diff_path_not_allowed");
    paths.push(path);
  }
  if (!paths.length || paths.length > 8 || new Set(paths).size !== paths.length ||
    (diff.match(/^diff --git /gm)?.length ?? 0) !== paths.length) throw new Error("invalid_diff");
  const headers = [...diff.matchAll(/^(---|\+\+\+) (.+)$/gm)];
  if (headers.length !== paths.length * 2 || paths.some((path, i) =>
    headers[i * 2]?.[1] !== "---" || ![`a/${path}`, "/dev/null"].includes(headers[i * 2]?.[2] ?? "") ||
    headers[i * 2 + 1]?.[1] !== "+++" || headers[i * 2 + 1]?.[2] !== `b/${path}`)) throw new Error("diff_path_not_allowed");
  if (/^\+(?!\+\+).*(?:@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable|\.skip\(|\.todo\(|\.only\()/m.test(diff))
    throw new Error("diff_suppresses_verification");
  return { diff, paths };
}

export interface AutofixPorts {
  readonly github: GithubPort;
  /** Fine-grained Contents writer for GitHub's atomic fingerprint-ref reservation. */
  readonly writer: GithubPort;
  readonly author: string;
  readonly propose: (finding: PublicFinding, issue: number) => Promise<string>;
  /** Returns only after git apply, type check and related tests have passed in an isolated container. */
  readonly verify: (diff: string, issue: number) => Promise<void>;
  readonly publish: (issue: GithubIssue, finding: PublicFinding) => Promise<number>;
}

/** Serialised by workflow concurrency per issue. A durable comment is reserved BEFORE the model call;
 * reruns, reopenings, lost responses, failed tests and a manually deleted branch cannot grant another attempt. */
export async function runAutofix(number: number, ports: AutofixPorts): Promise<string> {
  if (!Number.isSafeInteger(number) || number <= 0) return "invalid_issue";
  const github = ports.github;
  let comment: GithubComment | undefined, eligible = false, stage = "github_inspection_failed";
  try {
    const issue = await github.request<GithubIssue>("GET", `/issues/${number}`);
    const finding = parseIssueFinding(issue.body ?? "");
    if (!finding || issue.state !== "open" || issue.user.login !== ports.author ||
      !issue.labels.some(label => label.name === "auto-error") || issue.pull_request) return "not_managed_issue";
    const comments = await githubPages<GithubComment>(github, `/issues/${number}/comments`);
    const initial = autofixSkipReason(issue, comments, [], [], ports.author);
    if (initial) return initial;
    eligible = true;
    const related = await listErrorIssues(github);
    const refs = [
      ...await github.request<{ ref: string }[]>("GET", `/git/matching-refs/heads/${autofixBranch(number)}`),
      ...await github.request<{ ref: string }[]>("GET", `/git/matching-refs/${autofixFingerprintRef(finding.fingerprint).slice(5)}`),
    ];
    const pulls = await githubPages<FixPull>(github, "/pulls?state=all");
    const skip = autofixSkipReason(issue, comments, refs, pulls, ports.author, related);
    if (skip) return skip;
    // If the POST response is lost, do not POST a failure comment: the reservation may already exist.
    eligible = false;
    comment = await github.request<GithubComment>("POST", `/issues/${number}/comments`, {
      body: `${AUTOFIX_MARKER}\n자동 수정 시도를 예약함. 자동 재시도와 자동 병합은 하지 않음.`,
    });
    await github.request("POST", `/issues/${number}/labels`, { labels: ["autofix-attempted"] });
    stage = "fingerprint_reservation_failed";
    const main = await ports.writer.request<{ object: { sha: string } }>("GET", "/git/ref/heads/main");
    if (!/^[a-f0-9]{40}$/.test(main.object.sha)) throw new Error(stage);
    // GitHub creates a ref atomically: two different issue numbers with one fingerprint cannot both win.
    // This permanent claim is never updated/deleted, including after PR merge, branch deletion or a failed attempt.
    await ports.writer.request("POST", "/git/refs", { ref: autofixFingerprintRef(finding.fingerprint), sha: main.object.sha });
    stage = "model_or_transport_failed";
    const diff = await ports.propose(finding, number);
    if (!diff.trim() || diff.trim() === "NO_DIFF") { stage = "no_diff"; throw new Error(stage); }
    stage = "diff_or_verification_failed";
    await ports.verify(diff, number);
    stage = "issue_changed_before_publication";
    const latest = await github.request<GithubIssue>("GET", `/issues/${number}`);
    if (latest.state !== "open" || parseIssueFinding(latest.body ?? "")?.fingerprint !== finding.fingerprint ||
      !latest.labels.some(label => label.name === "auto-error")) throw new Error(stage);
    stage = "branch_or_pull_publication_failed";
    const pr = await ports.publish(issue, finding);
    stage = "result_comment_failed";
    await github.request("PATCH", `/issues/comments/${comment.id}`, {
      body: `${AUTOFIX_MARKER}\n타입 검사와 관련 회귀 테스트를 통과해 수정 PR #${pr}을 열었음. 자동 병합은 꺼져 있어 검토 필요.`,
    });
    return "pull_opened";
  } catch {
    // No arbitrary provider/model/test output is copied to GitHub or the runner log.
    try {
      if (eligible) {
        eligible = false;
        comment = await github.request<GithubComment>("POST", `/issues/${number}/comments`, { body: stoppedComment(stage) });
      } else if (comment) {
        await github.request("PATCH", `/issues/comments/${comment.id}`, { body: stoppedComment(stage) });
      }
    } catch { /* One attempted notification; a lost response cannot authorize another comment. */ }
    if (comment) {
      try { await github.request("POST", `/issues/${number}/labels`, { labels: ["autofix-failed"] }); }
      catch { /* The reserved attempt comment still prevents a retry. */ }
    }
    return "failed";
  }
}
