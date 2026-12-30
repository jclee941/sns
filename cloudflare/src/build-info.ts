export const BUILD_INFO_PATH = "/etc/sns-build-info.json";

export interface ContainerBuildInfo {
  readonly deployedCommit: string | null;
  readonly builtAt: string | null;
}

export const EMPTY_BUILD_INFO: ContainerBuildInfo = {
  deployedCommit: null,
  builtAt: null,
};

const SAFE_COMMIT = /^[A-Za-z0-9._-]{1,64}$/u;
const SAFE_BUILT_AT = /^[A-Za-z0-9.:+-]{1,64}$/u;

function parseBoundedToken(value: unknown, pattern: RegExp): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return pattern.test(trimmed) ? trimmed : null;
}

export function parseBuildInfo(raw: string): ContainerBuildInfo {
  if (!raw.trim()) return EMPTY_BUILD_INFO;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_BUILD_INFO;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return EMPTY_BUILD_INFO;
  }
  const obj = parsed as Record<string, unknown>;
  return {
    deployedCommit: parseBoundedToken(obj["deployedCommit"] ?? obj["commit"], SAFE_COMMIT),
    builtAt: parseBoundedToken(obj["builtAt"], SAFE_BUILT_AT),
  };
}

export type BuildInfoExec = (
  argv: readonly string[],
  options?: { readonly timeoutMs?: number },
) => Promise<{ readonly exitCode: number; readonly stdout: string }>;

export async function readContainerBuildInfo(exec: BuildInfoExec): Promise<ContainerBuildInfo> {
  try {
    const result = await exec(["/bin/cat", BUILD_INFO_PATH], { timeoutMs: 5_000 });
    if (result.exitCode !== 0) return EMPTY_BUILD_INFO;
    return parseBuildInfo(result.stdout);
  } catch {
    return EMPTY_BUILD_INFO;
  }
}
