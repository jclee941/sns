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
      let child: Bun.Subprocess | null = null;
      let childExited = false;
      let termReceived = false;
      // Forward TERM to the child and wait for child.exited before releasing .active and the leases,
      // so health never observes an inactive gap during drain (SIGKILL still reclaims the group).
      const forwardTerm = () => {
        termReceived = true;
        if (child !== null && !childExited) {
          try { child.kill("SIGTERM"); } catch { /* child already exited */ }
        }
      };
      process.on("SIGTERM", forwardTerm);
      try {
        if (termReceived) {
          process.exitCode = 143;
        } else {
          const enteredAt = Date.now();
          activity?.entered(enteredAt);
          child = Bun.spawn(command, {
            env: publishEnvironment(job, enteredAt, process.env),
            stdio: ["inherit", "inherit", "inherit", lease.fd, ticket.fd, ...(gate === null ? [] : [gate.fd])],
          });
          if (termReceived) {
            try { child.kill("SIGTERM"); } catch { /* child already exited */ }
          }
          process.exitCode = await child.exited;
          childExited = true;
        }
      } finally {
        process.off("SIGTERM", forwardTerm);
      }
    }
  } finally { await activity?.close(); }
}
