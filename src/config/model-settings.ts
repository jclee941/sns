import { join } from "node:path";
import { parseEnv, readEnv, readEnvText, upsertEnv } from "./env";
import { DEFAULT_LLM_BASE_URL, servedModels as listServedModels } from "./served-models";

/** Owner 2026-11-23 "모델변경엔드포인트구현": the live model keys by role, as files inside the mounted runtime directory.
 *  Every job reads its file per execution, so a change applies from each job's next run without a restart. */
export const MODEL_ROLES = {
  comment: { key: "SNS_LLM_MODEL", files: ["runtime.env", "review-generation/runtime.env", "model-config/review-eunji.env",
    "model-config/review-jieun.env", "jieun.env"] },
  post: { key: "SNS_POST_LLM_MODEL", files: ["review-generation/runtime.env"] },
  card: { key: "SNS_CARD_LLM_MODEL", files: ["review-generation/runtime.env"] },
  judge: { key: "SNS_CARD_JUDGE_MODEL", files: ["review-generation/runtime.env"] },
} as const;
export type ModelRole = keyof typeof MODEL_ROLES;
export const MODEL_ROLE_LIST = Object.keys(MODEL_ROLES) as ModelRole[];
export const MODEL_SETTING_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export type ModelSettings = Record<ModelRole, Record<string, string | null>>;

export async function readModelSettings(stateDir: string): Promise<ModelSettings> {
  const settings = {} as ModelSettings;
  const cache = new Map<string, Record<string, string> | null>();
  for (const role of MODEL_ROLE_LIST) {
    settings[role] = {};
    for (const file of MODEL_ROLES[role].files) {
      if (!cache.has(file)) {
        const text = await readEnvText(join(stateDir, file));
        cache.set(file, text === null ? null : parseEnv(text));
      }
      settings[role][file] = cache.get(file)?.[MODEL_ROLES[role].key] ?? null;
    }
  }
  return settings;
}

export async function readServedModelsFromState(stateDir: string, fetcher: typeof fetch): Promise<string[] | null> {
  const env = await readEnv(join(stateDir, "runtime.env"));
  return listServedModels(env.SNS_LLM_BASE_URL || DEFAULT_LLM_BASE_URL, env.CLIPROXY_API_KEY ?? "", fetcher);
}

export async function applyModelSettings(stateDir: string, model: string, roles: readonly ModelRole[]): Promise<void> {
  for (const role of new Set(roles)) {
    for (const file of MODEL_ROLES[role].files) {
      const path = join(stateDir, file);
      if (await readEnvText(path) !== null) await upsertEnv({ [MODEL_ROLES[role].key]: model }, path);
    }
  }
}
