import { appendFile } from "node:fs/promises";
import { writeSync } from "node:fs";
import assert from "node:assert/strict";
import { acquirePublishTurn } from "../../../src/config/publish-queue";
import { validateLockFd } from "../../../src/config/file-lock";

const [mode, lock, job] = Bun.argv.slice(2);
assert(lock && job);
if (mode === "wait" || mode === "position") {
  const turn = await acquirePublishTurn(lock, job, () => writeSync(1, "T"), mode === "position" ? () => writeSync(1, "G") : undefined);
  if (!turn) writeSync(1, "C");
  else {
    await using lease = turn.lease;
    await using ticket = turn.ticket;
    await using gate = turn.gate;
    await validateLockFd(lease.fd, lock, false);
    await appendFile(`${lock}.order`, `${job}\n`);
    writeSync(1, "I");
    await Bun.stdin.text();
  }
} else if (mode === "drain") {
  // Child fixture for publish-queue-cli SIGTERM drain verification: reports ready ("R"), reports
  // SIGTERM receipt ("T"), holds until stdin closes, then exits with the requested code.
  const exitCode = Number(Bun.argv[5] ?? "143");
  await validateLockFd(3, lock, false);
  const done = Promise.withResolvers<void>();
  const onTerm = () => {
    writeSync(1, "T");
  };
  process.on("SIGTERM", onTerm);
  writeSync(1, "R");
  await Bun.stdin.text();
  process.off("SIGTERM", onTerm);
  done.resolve();
  await done.promise;
  process.exitCode = exitCode;
} else {
  // Replacement for the selected CLI only: verify the same kernel proof inside the real wrapper.
  await validateLockFd(3, lock, false);
  await appendFile(`${lock}.order`, `${job}:${Bun.argv.slice(5).join(":")}\n`);
}
