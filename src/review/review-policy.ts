export type OperationMode = "review" | "legacy-public";

/** Missing/unknown mode is private; an ambient setting cannot loosen the runtime file. */
export function operationMode(
  environment: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>> = {},
): OperationMode {
  const configured = environment["SNS_OPERATION_MODE"], processMode = ambient["SNS_OPERATION_MODE"];
  return configured === "legacy-public" && (processMode === undefined || processMode === "legacy-public")
    ? "legacy-public" : "review";
}
