import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BUILD_INFO_PATH,
  EMPTY_BUILD_INFO,
  parseBuildInfo,
  readContainerBuildInfo,
} from "../src/build-info";

const DOCKERFILE_PATH = resolve(import.meta.dir, "../container/Dockerfile");

describe("parseBuildInfo", () => {
  test("parses deployedCommit and builtAt from build metadata JSON", () => {
    expect(
      parseBuildInfo('{"deployedCommit":"48e1b3879c0e1234567890abcdef1234567890ab","builtAt":"2026-12-30T16:00:00Z"}\n'),
    ).toEqual({
      deployedCommit: "48e1b3879c0e1234567890abcdef1234567890ab",
      builtAt: "2026-12-30T16:00:00Z",
    });
  });

  test("accepts legacy commit key and unknown placeholders", () => {
    expect(parseBuildInfo('{"commit":"unknown","builtAt":"unknown"}')).toEqual({
      deployedCommit: "unknown",
      builtAt: "unknown",
    });
  });

  test("returns nulls on empty, malformed, non-object, or unsafe values", () => {
    expect(parseBuildInfo("")).toEqual(EMPTY_BUILD_INFO);
    expect(parseBuildInfo("not-json")).toEqual(EMPTY_BUILD_INFO);
    expect(parseBuildInfo("[]")).toEqual(EMPTY_BUILD_INFO);
    expect(parseBuildInfo('{"deployedCommit":"bad commit\n","builtAt":"2026 01 01"}')).toEqual(EMPTY_BUILD_INFO);
    expect(parseBuildInfo(`{"deployedCommit":"${"a".repeat(65)}","builtAt":123}`)).toEqual(EMPTY_BUILD_INFO);
  });
});

describe("readContainerBuildInfo", () => {
  test("reads /etc/sns-build-info.json via bounded exec", async () => {
    let seenArgv: readonly string[] | undefined;
    let seenTimeout: number | undefined;
    const info = await readContainerBuildInfo(async (argv, options) => {
      seenArgv = argv;
      seenTimeout = options?.timeoutMs;
      return {
        exitCode: 0,
        stdout: '{"deployedCommit":"48e1b387","builtAt":"2026-12-30T16:00:00Z"}\n',
      };
    });
    expect(seenArgv).toEqual(["/bin/cat", BUILD_INFO_PATH]);
    expect(seenTimeout).toBe(5_000);
    expect(info).toEqual({
      deployedCommit: "48e1b387",
      builtAt: "2026-12-30T16:00:00Z",
    });
  });

  test("returns nulls gracefully when metadata file is absent or exec fails", async () => {
    expect(await readContainerBuildInfo(async () => ({ exitCode: 1, stdout: "" }))).toEqual(EMPTY_BUILD_INFO);
    expect(
      await readContainerBuildInfo(async () => {
        throw new Error("container_booting");
      }),
    ).toEqual(EMPTY_BUILD_INFO);
  });
});

describe("Dockerfile build metadata contract", () => {
  test("declares SNS_GIT_SHA and SNS_BUILT_AT args and writes read-only /etc/sns-build-info.json", () => {
    const dockerfile = readFileSync(DOCKERFILE_PATH, "utf8");
    expect(dockerfile).toContain("ARG SNS_GIT_SHA=unknown");
    expect(dockerfile).toContain("ARG SNS_BUILT_AT=unknown");
    expect(dockerfile).toContain("/etc/sns-build-info.json");
    expect(dockerfile).toContain("chmod 0444 /etc/sns-build-info.json");
  });
});
