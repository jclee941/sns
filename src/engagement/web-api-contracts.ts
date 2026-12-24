import type { BrowserBlocked, IncomingComment } from "./browser";
import type { WebPost } from "../integrations/threads-web-document";
import { mediaIdFromCode, postReference } from "../integrations/threads-web-document";
import type { WebHttpFailure, WebOperation } from "../integrations/threads-web-http";
import { GRAPH_RATE_CODES, type ThreadsHttpFailure } from "../integrations/threads-http";
import { GRAPH_RESTRICTED } from "./official-incoming";
export { mediaIdFromCode, postReference };

const operation = (id: string, name: string, mutation = false): WebOperation => ({
  id, name, path: "/api/graphql", mutation,
});

/** Primary shipped frontend operations; reads verified on 2026-11-01, effects inspected but not executed.
 * Operation IDs are provider contracts, not media, journal, web-user or app-user IDs. */
export const WEB_OPERATIONS = {
  user: operation("28745946068402217", "BarcelonaUserDialogByUsernameQuery"),
  profile: operation("39849374218010350", "BarcelonaProfilePageDirectQuery"),
  posts: operation("39634282946217079", "BarcelonaProfileThreadsTabDirectQuery"),
  followers: operation("28654420010924598", "BarcelonaFriendshipsFollowersTabQuery"),
  activity: operation("40468473336073145", "BarcelonaActivityFeedV2ListPaginationQuery"),
  target: operation("28873012262365569", "BarcelonaPostPageTargetQuery"),
  upward: operation("28723535360672864", "BarcelonaPostPageUpwardQuery"),
  downward: operation("28866850279676656", "BarcelonaPostPageDownwardQuery"),
  search: operation("28772240019136547", "BarcelonaSearchResultsRefetchableQuery"),
  repostMenu: operation("28745669221796322", "BarcelonaRepostMenuPopoverQuery"),
  like: operation("29134644422857818", "useTHLikeMutationLikeMutation", true),
  follow: operation("29037447875940505", "useTHFollowMutationFollowMutation", true),
  repost: operation("28937686075934491", "useTHCreateRepostMutation", true),
};

/** Opt out of optional product features. Only logged-in identity and persisted viewer-replied state are enabled.
 * These flags select response fields; they never fabricate a relation or evidence. */
export function featureVariables(names: readonly string[]): Record<string, boolean> {
  return Object.fromEntries(names.map(name => [`__relay_internal__pv__Barcelona${name}relayprovider`,
    name === "IsLoggedIn" || name === "HasViewerReplied"]));
}

const POST_FEATURES = [
  "HasCommunityPermalinkPivots", "HasPodcastV2Consumption", "HasPodcastV2Production", "HasInsightsPermalinkUFI",
  "HasBestOfThreads", "ShouldShowFediverseM1Features", "HasDearAlgoConsumption", "HasMetaAiContentAttachments",
  "HasMWRLocationConsumption", "ShouldFetchPostAuthorFullName", "IsLoggedIn", "MessagesHasLiveChatMessaging",
  "HasEventBadge", "MessagingHasMetaAIBot", "HasMembersOnlyReplyConsumption", "GenAIRepliesEnabled",
  "IsSearchDiscoveryEnabled", "HasCommunities", "HasGameScoreShare", "HasPublicViewCountCard",
  "HasCommunityEmojiUpdateCard", "HasCommunityEntityCard", "HasCommunityIntroCard", "HasCommunityChampionCard",
  "HasScorecardCommunity", "HasSportTeamAllegianceCard", "HasStitchedAttachment", "HasNewspaperLinkStyle",
  "HasMessaging", "HasProfileUpdatePost", "OptionalCookiesEnabled", "PostMediaReuseEnabled", "ShouldFulfillLightboxQuery",
  "CanSeeSponsoredContent", "HasUnseenReplies", "HasWebFavicons", "IsCrawler", "HasDearAlgoWebProduction",
  "HasCommunityTopContributors", "HasTopLevelSaveButton", "HasCustomLikesConsumption", "HasViewerReplied",
  "HasPrivateRepliesDeprecation", "HasGhostPostEmojiActivation", "HasGhostPostProduction", "HasKeyboardShortcuts",
  "HasNewsletterLinkPreview", "IsLoggedOutShareTestEnabled", "HasPodcastTranscriptConsumption",
  "HasPublicViewCountShareCard", "ShouldShowFediverseM075Features", "IsInternalUser",
];
export function postVariables(kind: "target" | "upward" | "downward" | "posts" = "target") {
  const nonTarget = new Set(["HasCommunityPermalinkPivots", "HasPodcastV2Production", "HasInsightsPermalinkUFI",
    "ShouldShowFediverseM1Features"]);
  const names: string[] = POST_FEATURES.filter(name => kind === "target" || !nonTarget.has(name));
  if (kind === "posts") names.push("HasProfileSelfReplyContext");
  if (kind === "upward" || kind === "downward") names.push("HasPermalinkIndentation");
  if (kind === "upward") names.push("HasPostAuthorNotifControls", "HasCommunityNoteWriteEntrypoint", "IsLoggedOut");
  return featureVariables(names);
}
const SEARCH_PROVIDER_VALUES: Readonly<Record<string, boolean>> = {
  "has_communities": true,
  "has_community_green_dot": false,
  "has_favicons": false,
  "has_live_chats": true,
  "has_serp_header": false,
  "__relay_internal__pv__BarcelonaHasSERPHeaderrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasCommunitiesOrLoggedOutrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasWebFaviconsrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasCommunityGreenDotrelayprovider": false,
  "__relay_internal__pv__BarcelonaMessagesHasLiveChatMessagingrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasCommunityTopContributorsrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasCommunityBobbleheadsrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasCommunityTrendingBadgingrelayprovider": false,
  "__relay_internal__pv__BarcelonaIsLoggedInrelayprovider": true,
  "__relay_internal__pv__BarcelonaShouldFetchPostAuthorFullNamerelayprovider": false,
  "__relay_internal__pv__BarcelonaHasDearAlgoConsumptionrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasMetaAiContentAttachmentsrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasMWRLocationConsumptionrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasEventBadgerelayprovider": false,
  "__relay_internal__pv__BarcelonaHasBestOfThreadsrelayprovider": true,
  "__relay_internal__pv__BarcelonaMessagingHasMetaAIBotrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasMembersOnlyReplyConsumptionrelayprovider": true,
  "__relay_internal__pv__BarcelonaGenAIRepliesEnabledrelayprovider": false,
  "__relay_internal__pv__BarcelonaIsSearchDiscoveryEnabledrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasCommunitiesrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasGameScoreSharerelayprovider": true,
  "__relay_internal__pv__BarcelonaHasPublicViewCountCardrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasCommunityEmojiUpdateCardrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasCommunityEntityCardrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasCommunityIntroCardrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasCommunityChampionCardrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasScorecardCommunityrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasSportTeamAllegianceCardrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasStitchedAttachmentrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasNewspaperLinkStylerelayprovider": false,
  "__relay_internal__pv__BarcelonaHasMessagingrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasProfileUpdatePostrelayprovider": true,
  "__relay_internal__pv__BarcelonaOptionalCookiesEnabledrelayprovider": true,
  "__relay_internal__pv__BarcelonaPostMediaReuseEnabledrelayprovider": false,
  "__relay_internal__pv__BarcelonaShouldFulfillLightboxQueryrelayprovider": true,
  "__relay_internal__pv__BarcelonaCanSeeSponsoredContentrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasUnseenRepliesrelayprovider": false,
  "__relay_internal__pv__BarcelonaIsCrawlerrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasDearAlgoWebProductionrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasTopLevelSaveButtonrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasCustomLikesConsumptionrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasViewerRepliedrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasPrivateRepliesDeprecationrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasGhostPostEmojiActivationrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasGhostPostProductionrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasKeyboardShortcutsrelayprovider": false,
  "__relay_internal__pv__BarcelonaHasNewsletterLinkPreviewrelayprovider": true,
  "__relay_internal__pv__BarcelonaIsLoggedOutShareTestEnabledrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasPodcastTranscriptConsumptionrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasPodcastV2Consumptionrelayprovider": true,
  "__relay_internal__pv__BarcelonaHasPublicViewCountShareCardrelayprovider": false,
  "__relay_internal__pv__BarcelonaShouldShowFediverseM075Featuresrelayprovider": true,
  "__relay_internal__pv__BarcelonaIsInternalUserrelayprovider": false
};
export const searchVariables = (query: string) => ({
  query, recent: 0, first: 10, last: null, after: null, before: null,
  meta_place_id: null, pinned_ids: null, power_search_info: null, requested_subtab: null, search_surface: "default",
  serp_session_id: crypto.randomUUID(), tagID: null, trend_fbid: null, ...SEARCH_PROVIDER_VALUES,
});
export const activityVariables = () => ({
  first: 20, after: null, selected_filters: null,
  ...featureVariables(["HasCommunityTopContributors", "HasWebFavicons", "HasActivityFeedMessageButton",
    "ActivityFeedBlockHideReply", "HasViewerReplied"]),
});
export const followerVariables = () => featureVariables([
  "IsInternalUser", "IsLoggedIn", "IsCrawler", "ShouldShowFediverseLists",
]);
export const profileVariables = () => featureVariables([
  "IsLoggedIn", "HasProfileInformTreatmentInfo", "HasMessaging", "IsLoggedOut", "HasPodcastV2Production",
  "HasInsightsProfileM2", "IsInternalUser", "HasPublicViewCountShareCard", "MessagesHasLiveChatMessaging",
  "HasEventBadge", "HasCommunitiesOrLoggedOut", "HasWebFavicons", "HasCommunityTopContributors",
  "ShouldShowFediverseM1Features", "OptInNotifWebEnabled",
]);

export const WEB_ORIGIN = "https://www.threads.com";
export const WEB_ID = /^[1-9]\d{0,63}$/;
export const WEB_USERNAME = /^[a-z0-9._]{1,30}$/;

export const webBlocked = (reason: BrowserBlocked["reason"], detail: string): BrowserBlocked => ({ status: "blocked", reason, detail });
export function webFailure(failure: WebHttpFailure, stage: string): BrowserBlocked {
  if (failure.status === "rate_limited") return {
    status: "blocked", reason: "rate_limit", detail: `web_${stage}_rate_limit`, retryAt: failure.retryAt,
  };
  return webBlocked(failure.status === "identity_mismatch" ? "identity_mismatch" :
    failure.status === "invalid_response" ? "missing_data" : "browser_error", `web_${stage}_${failure.status}`);
}

export function graphFailure(failure: ThreadsHttpFailure, stage: string, now: number): BrowserBlocked {
  switch (failure.status) {
    case "api_error":
      if (failure.apiSubcode === 2207051) return webBlocked("browser_error", GRAPH_RESTRICTED);
      if (failure.retryAt !== undefined || failure.httpStatus === 429 ||
        (failure.apiCode !== null && GRAPH_RATE_CODES.includes(failure.apiCode))) {
        return { status: "blocked", reason: "rate_limit", detail: `graph_${stage}_rate_limit`, retryAt: failure.retryAt ?? now };
      }
      return webBlocked("browser_error", `graph_${stage}_refused`);
    case "account_mismatch": return webBlocked("identity_mismatch", `graph_${stage}_account`);
    case "invalid_input": return webBlocked("invalid_input", `graph_${stage}_input`);
    case "missing_data": case "invalid_response": return webBlocked("missing_data", `graph_${stage}_${failure.status}`);
    case "network": case "uncertain": return webBlocked("browser_error", `graph_${stage}_${failure.status}`);
    default: { const impossible: never = failure; return impossible; }
  }
}


export const sameWebPost = (a: WebPost, b: WebPost) => a.mediaId === b.mediaId && a.providerId === b.providerId &&
  a.user.id === b.user.id && a.candidate.id === b.candidate.id && a.candidate.permalink === b.candidate.permalink &&
  a.candidate.username === b.candidate.username && a.candidate.text === b.candidate.text && a.isReply === b.isReply;
export const sameIncomingComment = (a: IncomingComment, b: IncomingComment) =>
  a.body === b.body && (b.parentText === undefined || a.parentText === b.parentText) &&
  a.evidence.commenter === b.evidence.commenter && a.evidence.parentId === b.evidence.parentId &&
  a.evidence.parentPermalink === b.evidence.parentPermalink && a.evidence.replyId === b.evidence.replyId &&
  a.evidence.replyPermalink === b.evidence.replyPermalink && a.evidence.repliedAt === b.evidence.repliedAt;
