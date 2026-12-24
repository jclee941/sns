import { parseArgs } from "node:util";
import { createThreadsEngagement } from "./engagement";
import { getGrantedScopes, getPublishingLimits } from "../integrations/threads";
import { publicBaseUrl } from "../config/served-models";
import { DEFAULT_DATA_DIR, readEnv, upsertEnv } from "../config/env";
import { operationMode } from "../review/review-policy";
import { createReciprocityStore } from "./reciprocity-journal";
import { rankQualityCandidates } from "./account-quality";

export async function runEngagementCli(args: readonly string[] = Bun.argv.slice(2)): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      query: { type: "string", default: "생활 꿀팁" },
      limit: { type: "string", default: "10" },
      execute: { type: "boolean", default: false },
    },
  });
  const [command = "status", postId] = positionals;
  const DISCLOSURE_OR_SOLICITATION = /https?:\/\/|www\.|쿠팡|파트너스|수수료|공구|협찬|유료광고|스하리|반하리|맞팔|리포스트\s*해|선거|정치|투자|대출|코인|치료|의학|카지노/;
  const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));

  // Owner review precedes every Graph, model and effect call; an unreadable runtime file stays private.
  if (values.execute) {
    let file: Record<string, string> = {};
    try { file = await readEnv(); } catch (error) { if (!(error instanceof Error)) throw error; }
    if (operationMode(file, process.env) === "review") {
      output({ status: "paused", reason: "owner_review_required" });
      return 0;
    }
  }

  try {
    const grantedScopes = await getGrantedScopes();
    const client = await createThreadsEngagement({ grantedScopes });
    const execute = async (targetId: string) => {
      const env = await readEnv();
      if (env.SNS_WRITES_PAUSED_REASON) {
        return { status: "paused", reason: env.SNS_WRITES_PAUSED_REASON };
      }
      const quota = await getPublishingLimits();
      if (quota.quota_usage >= quota.config.quota_total) {
        return { status: "quota", source: "threads", used: quota.quota_usage, limit: quota.config.quota_total };
      }
      const result = await client.executeRepost(targetId);
      if (result.status === "account_restricted") {
        await upsertEnv({ SNS_WRITES_PAUSED_REASON: `meta_activity_restriction_${result.apiSubcode}` });
      }
      return result;
    };
    switch (command) {
      case "status":
        output({
          accountId: client.accountId,
          ...client.capabilities,
          writesPausedReason: (await readEnv()).SNS_WRITES_PAUSED_REASON ?? null,
          consentUrl: `${publicBaseUrl()}/threads/login?engagement=1`,
        });
        break;
      case "search":
        output(await client.findKeywordCandidates(values.query, Number(values.limit)));
        break;
      case "run": {
        const found = await client.findKeywordCandidates(values.query, Number(values.limit));
        if (found.status !== "candidates") {
          output(found);
          break;
        }
        const eligible = found.candidates.filter(candidate =>
          candidate.text.trim().length >= 40 && !DISCLOSURE_OR_SOLICITATION.test(candidate.text));
        const ranked = await rankQualityCandidates({
          browser: {}, now: Date.now,
          store: createReciprocityStore(process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR, client.accountId),
        }, eligible);
        if (ranked.status === "blocked") { output(ranked); break; }
        let selected = false;
        for (const { candidate, quality } of ranked.value) {
          if (quality.verdict === "likely_automated") continue;
          const plan = await client.planRepost(candidate.id);
          if (plan.status === "already_handled") continue;
          selected = true;
          if (plan.status !== "planned") {
            output(plan);
            break;
          }
          if (!values.execute) {
            output({ ...plan, candidate });
            break;
          }
          output({ ...await execute(candidate.id), username: candidate.username, permalink: candidate.permalink });
          break;
        }
        if (!selected) output({ status: "no_eligible_candidates", inspected: found.candidates.length });
        break;
      }
      case "repost": {
        if (!postId) throw new TypeError("숫자 게시물 ID가 필요합니다.");
        if (!values.execute) {
          output(await client.planRepost(postId));
          break;
        }
        output(await execute(postId));
        break;
      }
      default:
        throw new TypeError("명령은 status, search, run, repost 중 하나여야 합니다.");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "교류 작업이 실패했습니다.");
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exitCode = await runEngagementCli();
