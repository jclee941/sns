/** Proven by one owner-authorized UI unfollow on 2026-11-13; retained fixture in
 * tests/evidence/unfollow/captured-operation.json. Execution additionally requires
 * SNS_UNFOLLOW_ENABLED=true in the trusted runtime file; absence stays disabled. */
type Selection = { readonly name: string; readonly key: string };
export type NativeUnfollowContract = {
  readonly name: string;
  readonly id: string;
  readonly argumentNames: readonly string[];
  readonly targetArgument: string;
  readonly containerArgument: string;
  readonly response: {
    readonly root: Selection; readonly user: Selection; readonly id: Selection;
    readonly relation: Selection; readonly following: Selection; readonly requested: Selection;
  };
};
export const NATIVE_UNFOLLOW_CONTRACT: NativeUnfollowContract | null = {
  name: "useTHFollowMutationUnfollowMutation",
  id: "25812542025061756",
  argumentNames: ["target_user_id", "media_id_attribution", "container_module", "ranking_info_token",
    "barcelona_source_quote_post_id", "barcelona_source_reply_id"],
  targetArgument: "target_user_id",
  containerArgument: "container_module",
  response: {
    root: { name: "xdt_text_app_unfollow_user", key: "data" },
    user: { name: "user", key: "user" },
    id: { name: "id", key: "id" },
    relation: { name: "friendship_status", key: "friendship_status" },
    following: { name: "following", key: "following" },
    requested: { name: "outgoing_request", key: "outgoing_request" },
  },
};
export function unfollowEnabled(env: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return NATIVE_UNFOLLOW_CONTRACT !== null && env["SNS_UNFOLLOW_ENABLED"] === "true" &&
    (ambient["SNS_UNFOLLOW_ENABLED"] === undefined || ambient["SNS_UNFOLLOW_ENABLED"] === "true");
}
