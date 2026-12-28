import { acquirePublishTurn, COALESCED, exactPublishSelection } from "../config/publish-queue";
import { trackPublishRun } from "./job-outcomes";

export function publishEnvironment(job: string, enteredAt: number, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const key = ({ comments: "SNS_COMMENTS_DEADLINE_AT", followers: "SNS_FOLLOWERS_DEADLINE_AT",
    invitations: "SNS_INVITATIONS_DEADLINE_AT", exchange: "SNS_EXCHANGE_DEADLINE_AT" } as Record<string, string>)[job];
  if (key === undefined || env.SNS_PUBLISH_BUDGET_MS === undefined) return { ...env, SNS_PUBLISH_ENTERED_AT: String(enteredAt) };
  const budget = Number(env.SNS_PUBLISH_BUDGET_MS);
  if (!Number.isSafeInteger(budget) || budget <= 0) throw new Error("invalid_publish_budget");
  return { ...env, SNS_PUBLISH_ENTERED_AT: String(enteredAt), [key]: String(enteredAt + budget) };
}

if (import.meta.main) {
  const [lock, job, ...command] = Bun.argv.slice(2);
  if (!lock || !job || !command.length) throw new Error("invalid_publish_command");
  let activity: Awaited<ReturnType<typeof trackPublishRun>> | undefined;
  try {
    const turn = await acquirePublishTurn(lock, job, async () => {
      const directory = process.env.SNS_JOB_OUTCOMES_DIR;
      if (directory && !exactPublishSelection(job)) activity = await trackPublishRun(directory, job);
    });
    if (turn === null) process.exitCode = COALESCED;
    else {
      await using lease = turn.lease;
      await using ticket = turn.ticket;
      await using gate = turn.gate;
      const enteredAt = Date.now();
      activity?.entered(enteredAt);
      // TERM may kill this wrapper first. Both leases remain with the CLI until its drain ends.
      const child = Bun.spawn(command, { env: publishEnvironment(job, enteredAt, process.env),
        stdio: ["inherit", "inherit", "inherit", lease.fd, ticket.fd, ...(gate === null ? [] : [gate.fd])] });
      process.exitCode = await child.exited;
    }
  } finally { await activity?.close(); }
}
