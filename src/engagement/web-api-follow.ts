import { isRecord as object } from "../config/record";
import type { BrowserResult, FollowBackResult, FollowBackTarget, ProfileFollowState } from "./browser";
import type { createWebApiReader } from "./web-api-read";
import type { createThreadsWebHttp } from "../integrations/threads-web-http";
import type { WebAccount } from "../integrations/threads-session";
import { WEB_ID, WEB_USERNAME, WEB_OPERATIONS, webBlocked } from "./web-api-contracts";

export function createWebApiFollow(context: {
  readonly http: ReturnType<typeof createThreadsWebHttp>;
  readonly reader: ReturnType<typeof createWebApiReader>;
  readonly account: WebAccount;
  readonly uncertain: Set<string>;
  readonly run: <T>(work: () => Promise<T>) => Promise<T | ReturnType<typeof webBlocked>>;
}) {
  const { http, reader, account, uncertain, run } = context;
  const missing = (detail: string) => webBlocked("missing_data", detail);
  async function profileState(target: FollowBackTarget, follower: boolean): Promise<BrowserResult<ProfileFollowState>> {
    if (!WEB_ID.test(target.id) || !WEB_USERNAME.test(target.username) || target.username === account.username ||
      target.id === account.webId) return webBlocked("invalid_input", "follow_target");
    const found = await reader.profile(target);
    if (found.status === "blocked") return found;
    const relation = found.value.relation;
    if (relation === null || (relation.following && relation.outgoingRequest) || (follower && !relation.followedBy)) {
      return missing(follower ? "web_not_a_follower" : "web_relation_missing");
    }
    return { status: "ok", value: relation.following ? "already" : relation.outgoingRequest ? "requested" : "ready" };
  }
  async function followTarget(target: FollowBackTarget, follower: boolean, mediaId?: string): Promise<FollowBackResult> {
    const key = `follow:${target.id}`, nameKey = `follow-name:${target.username}`;
    if (uncertain.has(key) || uncertain.has(nameKey)) return { status: "uncertain" };
    let attempted = false;
    const result = await run(async (): Promise<FollowBackResult> => {
      const before = await profileState(target, follower);
      if (before.status === "blocked") return before;
      if (before.value !== "ready") return before.value === "requested" && !follower
        ? missing("follow_request_pending") : { status: before.value };
      const viewer = await reader.freshIdentity();
      if (viewer.status === "blocked") return viewer;
      attempted = true; uncertain.add(key); uncertain.add(nameKey);
      const response = await http.graphql(WEB_OPERATIONS.follow, {
        target_user_id: target.id, container_module: "text_post_app_profile", media_id_attribution: mediaId ?? null,
        ranking_info_token: null, barcelona_source_quote_post_id: null, barcelona_source_reply_id: null,
        canonical_supp_nav_chain_with_topic_tag_media_id: null,
      });
      if (response.status !== "ok") return { status: "uncertain" };
      const user = object(response.value) && object(response.value.data) ? response.value.data.user : null;
      const relation = object(user) ? user.friendship_status : null;
      if (!object(user) || user.id !== target.id || !object(relation) ||
        typeof relation.following !== "boolean" || typeof relation.outgoing_request !== "boolean" ||
        (!relation.following && !relation.outgoing_request)) return { status: "uncertain" };
      const after = await profileState(target, follower);
      if (after.status === "blocked") return { status: "uncertain" };
      const status = relation.following && after.value === "already" ? "done" :
        relation.outgoing_request && after.value === "requested" ? "requested" : "uncertain";
      if (status === "done" || (follower && status === "requested")) { uncertain.delete(key); uncertain.delete(nameKey); }
      return { status: !follower && status === "requested" ? "uncertain" : status };
    });
    return attempted && result.status === "blocked" ? { status: "uncertain" } : result;
  }
  return { profileState, followTarget };
}
