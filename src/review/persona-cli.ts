import { parseArgs } from "node:util";
import { readEnv } from "../config/env";
import { getPersona, PERSONAS, PersonaConfigError, personaUsername } from "../config/personas";
import { writeFillerPost } from "../content/writer";
import { PersonaEvidenceError } from "../content/persona-evidence";
import {
  openPersonaInputStore, PersonaInputError, readPersonaStdin, recordCliPersonaInput, resolvePersonaInputAuthority,
} from "./persona-input";
import type { PersonaInputPorts } from "./persona-input";
import { REVIEW_RUNTIME_PATHS } from "../config/runtime-paths";

export interface PersonaCliPorts extends PersonaInputPorts {
  readonly stdin: () => Promise<string>;
  readonly now: () => number;
  readonly output: (value: unknown) => void;
  readonly error: (value: unknown) => void;
}
const defaults: PersonaCliPorts = {
  environment: readEnv, processEnv: process.env, paths: REVIEW_RUNTIME_PATHS,
  stdin: readPersonaStdin, now: Date.now,
  output: value => console.log(JSON.stringify(value)), error: value => console.error(JSON.stringify(value)),
};

export async function runPersonaCli(args: readonly string[] = Bun.argv.slice(2), ports: PersonaCliPorts = defaults): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: [...args], allowPositionals: true,
      options: { persona: { type: "string" }, count: { type: "string" }, stdin: { type: "boolean" },
        format: { type: "string" }, "import-id": { type: "string" }, field: { type: "string" }, question: { type: "string" } },
    });
    const command = positionals[0] ?? "status";
    if (positionals.length > 1) throw new TypeError("usage");
    if (["input", "import", "set", "show", "inputs"].includes(command)) {
      if (values.count !== undefined || (command !== "set" && values.field !== undefined)) throw new TypeError("usage");
      const authority = await resolvePersonaInputAuthority(ports, values.persona);
      const store = await openPersonaInputStore(authority);
      if (command === "show" || command === "inputs") {
        if (values.stdin || values.format !== undefined || values["import-id"] !== undefined) throw new TypeError("usage");
        if (command === "show") ports.output(await store.view({
          question: values.question ?? "background occupation commute preferences voice background-note",
          configuredFiction: getPersona(authority.account.persona).profile, now: ports.now(),
        }));
        else {
          const state = await store.read();
          ports.output({ status: "private_inputs", revision: state.revision, sources: state.sources.length,
            coverage: state.checkpoints.map(({ source, scope, status }) => ({ source, scope, status })),
            telegramHistory: "received-updates-only", attachments: "not-collected" });
        }
        return 0;
      }
      if (values.stdin !== true || values.question !== undefined ||
        (values.format !== undefined && values.format !== "text" && values.format !== "json")) throw new TypeError("usage");
      let body = await ports.stdin(), format = values.format as "text" | "json" | undefined;
      if (command === "set") {
        if (!values.field || values.format !== undefined) throw new TypeError("usage");
        body = JSON.stringify({ version: 1, text: body, declarations: [{ field: values.field, value: body }] });
        format = "json";
      }
      ports.output(await recordCliPersonaInput(store, authority, body, {
        format, importId: values["import-id"], now: ports.now(),
      }));
      return 0;
    }
    if (values.stdin || values.format !== undefined || values["import-id"] !== undefined ||
      values.field !== undefined || values.question !== undefined) throw new TypeError("usage");
    const envPath = ports.processEnv["SNS_ENV_PATH"];
    const env = envPath === undefined ? await readEnv() : await ports.environment(envPath);
    switch (command) {
      case "status":
        ports.output({
          selected: getPersona(env["SNS_PERSONA"]).id,
          personas: Object.values(PERSONAS).map(persona => ({
            ...persona, username: personaUsername(persona.id, env),
          })),
        });
        return 0;
      case "preview": {
        const persona = getPersona(values.persona ?? env["SNS_PERSONA"]);
        const count = Number(values.count ?? 1);
        if (!Number.isSafeInteger(count) || count < 1 || count > 3) throw new RangeError("count");
        const previous: string[] = [], excluded: string[] = [];
        for (let i = 0; i < count; i++) {
          const post = await writeFillerPost(previous, excluded, { persona: persona.id });
          ports.output({ status: "preview", ...post });
          previous.push(post.main);
          excluded.push(post.theme);
        }
        return 0;
      }
      default:
        throw new TypeError("usage");
    }
  } catch (error) {
    const reason = error instanceof PersonaConfigError || error instanceof PersonaInputError || error instanceof PersonaEvidenceError ? error.reason
      : error instanceof TypeError || error instanceof RangeError ? "usage" : "generation_failed";
    ports.error({ status: "error", reason });
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runPersonaCli();
