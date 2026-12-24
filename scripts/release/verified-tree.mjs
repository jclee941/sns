// A release may reuse the merged PR's "verify" run instead of repeating the host suites, but only when GitHub
// proves it verified the same source: the merge commit's tree equals the PR head's tree, or differs from it only by
// release image-pin commits (digest lines of deploy/k3s/kustomization.yaml, still validated by check-pins.sh in the
// release), the PR's own changes were not documentation-only (ci.yml skips the suites for those), and a "verify" check
// run on that head succeeded. Anything missing or different keeps the full verification. Prints reuse=true|false and a
// reason for GITHUB_OUTPUT.

const docsOnly = paths => paths.length > 0 && paths.every(path => path.endsWith(".md") || path.startsWith("docs/") || path.startsWith(".omo/"));
const PIN_FILE = "deploy/k3s/kustomization.yaml";

/** True when a `git diff --unified=0` text changes nothing but image digest lines of the pin file. */
export function pinOnlyDiff(diff) {
  if (typeof diff !== "string" || diff.trim() === "") return false;
  let changed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { if (line !== `diff --git a/${PIN_FILE} b/${PIN_FILE}`) return false; continue; }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      if (line !== `--- a/${PIN_FILE}` && line !== `+++ b/${PIN_FILE}`) return false;
      continue;
    }
    if (/^[+-]/u.test(line)) {
      if (!/^[+-] {4}digest: sha256:[0-9a-f]{64}$/u.test(line)) return false;
      changed++;
    }
  }
  return changed > 0;
}

/** Pure decision over the GitHub facts. `treeDiff` is the head-to-merge diff, read only when the trees differ. */
export function reuseDecision({ sha, pulls, mergeTree, headTree, treeDiff, files, checkRuns }) {
  const pr = pulls.find(pull => pull.merged_at && pull.merge_commit_sha === sha);
  if (!pr) return { reuse: false, reason: "no_merged_pull_request" };
  if (!mergeTree || !headTree || mergeTree !== headTree && !pinOnlyDiff(treeDiff)) return { reuse: false, reason: "tree_differs" };
  if (!files) return { reuse: false, reason: "files_unknown" };
  if (docsOnly(files)) return { reuse: false, reason: "pull_request_suites_skipped" };
  if (!checkRuns.some(run => run.name === "verify" && run.head_sha === pr.head.sha && run.conclusion === "success"))
    return { reuse: false, reason: "verify_not_successful" };
  return { reuse: true, reason: `pull_request_${pr.number}` };
}

async function github(path) {
  const response = await fetch(`https://api.github.com/repos/${process.env.REPO}/${path}`, {
    headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`github_${response.status}`);
  return response.json();
}

if (import.meta.main) {
  let decision;
  try {
    const sha = process.env.SHA ?? "";
    if (!/^[0-9a-f]{40}$/u.test(sha)) throw new Error("invalid_sha");
    const pulls = await github(`commits/${sha}/pulls`);
    const pr = Array.isArray(pulls) ? pulls.find(pull => pull.merged_at && pull.merge_commit_sha === sha) : undefined;
    const [merge, head, files, checks] = pr ? await Promise.all([
      github(`git/commits/${sha}`), github(`git/commits/${pr.head.sha}`),
      github(`pulls/${pr.number}/files?per_page=100`), github(`commits/${pr.head.sha}/check-runs?check_name=verify`),
    ]) : [];
    let treeDiff;
    if (pr && merge?.tree?.sha && head?.tree?.sha && merge.tree.sha !== head.tree.sha) {
      // Release pin commits land on main after each merge, so a branch cut before one differs only by those digests.
      await Bun.$`git fetch --quiet --depth=1 --no-tags origin ${pr.head.sha}`;
      treeDiff = await Bun.$`git diff --unified=0 --no-color --no-ext-diff ${pr.head.sha} ${sha}`.text();
    }
    decision = reuseDecision({ sha, pulls: Array.isArray(pulls) ? pulls : [], mergeTree: merge?.tree?.sha, headTree: head?.tree?.sha, treeDiff,
      // A PR listing that may span more than one page is unknown here and keeps the full run.
      files: Array.isArray(files) && files.length < 100 ? files.map(file => file.filename) : null,
      checkRuns: checks?.check_runs ?? [] });
  } catch (error) {
    decision = { reuse: false, reason: error instanceof Error ? error.message.replace(/[^a-z0-9_]/giu, "_").slice(0, 60) : "error" };
  }
  console.log(`reuse=${decision.reuse}`);
  console.log(`reason=${decision.reason}`);
}
