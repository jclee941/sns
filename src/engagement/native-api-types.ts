import type { BrowserBlocked, BrowserCandidate, BrowserResult, OriginalPostReader, Page, ReplyCard } from "./browser";
import type { IncomingComment, IncomingCommentState } from "./browser-comments";
import type { FollowBackTarget, FollowerRelation } from "./browser-followers";
import type { IncomingWeb } from "./incoming-comment-types";
import type { WebPerson, WebPost } from "./web-api-data";
import type { WebAccount } from "../integrations/threads-session";
import type { PostImageContext } from "../content/post-images";

/** Receives the local base deadline and response time; persistent callers return the locked deadline. */
export type FollowRateLimitWriter = (retryAt: number, observedAt: number) => Promise<number | void>;

/** Complete selected workflow; optional legacy capabilities are required in this adapter. */
export type NativeApiPort = Required<Omit<IncomingWeb, "discoverHints">> & Pick<IncomingWeb, "discoverHints"> & {
  /** Optional for legacy adapters; the native factory supplies this read-only recovery capability. */
  readonly originalPost?: OriginalPostReader;
};

export type NativeApiOptions = {
  readonly dataDir?: string;
  readonly expectedUsername: string;
  /** Independent numeric web viewer ID, never the official Graph account ID. */
  readonly expectedBrowserId: string;
  readonly cdpUrl: string;
  readonly loaderPath: string;
  readonly now?: () => number;
  readonly onRateLimit?: (retryAt: number) => Promise<void>;
  readonly followRetryAt?: number;
  readonly onFollowRateLimit?: FollowRateLimitWriter;
  /** Admission deadline for cheap outer reply pages in a dedicated discovery run. */
  readonly replyContinuationBefore?: number;
  /** Admission deadline for starting additional follower scan pages before job timeout. */
  readonly followerScanBefore?: number;
  /** Cancellation closes only this factory's target and drains any admitted operation. */
  readonly signal?: AbortSignal;
};

/** Native producers receive no action controls, pointer input, composer or network-snoop port. */
export type NativeApiPage = Pick<Page, "goto" | "evaluate">;

/** JSON-serializable common input to the fixed page readers/executors, never native auth material. */
export type NativeApiPageInput = {
  /** Checked synchronously at the final dispatch boundary, even if CDP delivers a stale command. */
  readonly sendBy?: number;
  readonly account: WebAccount;
  readonly path: string;
  readonly now: number;
};

/** Factory-owned resources shared by both producers. Public methods enter run exactly once;
 * internal reader methods below run inside that gate and must not acquire it again. */
export interface NativeApiContext {
  readonly dataDir?: string;
  readonly page: NativeApiPage;
  readonly account: WebAccount;
  readonly now: () => number;
  readonly run: <T>(work: () => Promise<T>, effect?: boolean) => Promise<T | BrowserBlocked>;
  /** Validated Threads pathname on the single owned page, without selector waits. */
  readonly navigate: (path: string) => Promise<void>;
  /** Stops this instance on a shared provider wait. Only a future provider deadline is persisted;
   * undefined means no supplied deadline, never permission to invent or clear a hold. */
  readonly onRateLimit: (retryAt: number | undefined) => Promise<void>;
  /** Persisted follow-only deadline; it never gates reads or other mutations. */
  readonly followRetryAt?: number;
  readonly onFollowRateLimit?: FollowRateLimitWriter;
  readonly replyContinuationBefore?: number;
  readonly followerScanBefore?: number;
  /** In-memory dispatch markers, not a journal. Add before the lazy subscription/POST starts. */
  readonly uncertain: Set<string>;
}

/** Same canonical facts as HTTP, with required exact provider identity and liked/media facts.
 * candidate.id = journal FBID; mediaId = media PK; providerId = provider/Relay ID; code = shortcode.
 * user.id is the author's web PK. None of these identifiers substitutes for another.
 * canReply, replied, liked and reposted remain independent booleans; replyLevel null is unknown. */
export type NativeApiPost = Omit<WebPost, "providerId" | "photo"> & {
  /** Ephemeral sanitized CDN references; removed before a hydrated canonical result leaves the reader. */
  readonly imageSources?: readonly string[];
  readonly providerId: string;
  readonly code: string;
  readonly candidate: WebPost["candidate"] & {
    readonly evidence: NonNullable<BrowserCandidate["evidence"]> & {
      readonly liked: boolean;
      readonly mediaType: NonNullable<NonNullable<BrowserCandidate["evidence"]>["mediaType"]>;
    };
  };
};

/** A fresh exact profile; missing relationship fields cannot become false. */
export type NativeApiProfile = Omit<WebPerson, "relation"> & { readonly relation: FollowerRelation };

/** Provider-keyed ancestry plus a separately reread canonical parent, never list-order inference. */
export type NativeApiParent = {
  readonly parent: NativeApiPost;
  readonly childReplyLevel: number;
};

/** Both public replyLevel fields must receive this same proven child depth. Depth 1 is valid only
 * with an owner-authored original parent (isReply false, replyLevel 0); contradictory proof blocks.
 * Nested incoming likes remain separate from automatic reply eligibility. */
export type NativeApiIncoming = IncomingCommentState & {
  readonly child: NativeApiPost;
  readonly parent: NativeApiPost;
  readonly comment: IncomingComment & { readonly replyLevel: number; readonly parentImageContext?: PostImageContext };
  readonly replyLevel: number;
};

export type NativeApiReadPort = Pick<NativeApiPort,
  "identity" | "accountQualityEvidence" | "relationship" | "discover" | "discoverHints" | "inboundAuthors" | "replyCards" | "commenterProof" |
  "incomingComment" | "observeCommentLike" | "incomingCommentState" | "incomingRepliesPage" | "activityCards" |
  "reactionEvidence" | "latestPost" | "originalPost" | "persistedReply" | "followers" | "recentOwnPosts">;

/** Sanitized own text; provider, media PK, journal ID and shortcode retain separate meanings. */
export type NativePersonaRow = {
  readonly imageContext?: PostImageContext;
  readonly providerId: string;
  readonly mediaId: string;
  readonly id: string;
  readonly code: string;
  readonly authorId: string;
  readonly username: string;
  readonly text: string;
  readonly publishedAt: number;
  readonly permalink: string;
  readonly isReply: boolean;
  readonly quoted: boolean;
  readonly replyLevel: number | null;
  readonly parentPermalink: string | null;
};
export type NativePersonaPage = {
  readonly source: "threads-native-api";
  readonly ownerId: string;
  readonly ownerUsername: string;
  readonly observedAt: number;
  readonly scope: string;
  readonly requestedAfter: string | null;
  readonly nextAfter: string | null;
  readonly more: boolean;
  /** The outer direct-child endpoint may finish while inner reply branches remain unsupported. */
  readonly childrenComplete: boolean;
  readonly rows: readonly NativePersonaRow[];
};
/** Independent private-data capability. It does not broaden IncomingWeb or construct social actions. */
export type NativePersonaResult<T> = { readonly status: "ok"; readonly value: T } | (BrowserBlocked & {
  /** Exact native page failure provenance; host validation and run-gate failures remain unscoped. */
  readonly nativeScope?: "target" | "instance";
});
export interface NativePersonaReadPort {
  ownerPostsPage(after: string | null): Promise<NativePersonaResult<NativePersonaPage>>;
  authoredRepliesPage(permalink: string, after: string | null): Promise<NativePersonaResult<NativePersonaPage>>;
  ownedPost(permalink: string): Promise<NativePersonaResult<NativePersonaRow>>;
}

export type NativeApiEffectPort = Pick<NativeApiPort,
  "plan" | "planRepost" | "planFollowBack" | "followBack" | "follow" | "unfollow" |
  "like" | "likeComment" | "repost" | "reply" | "replyToComment">;

/** Fixed reads only. Every method below port is internal and ungated; callers already hold run.
 * Reads establish fresh viewer/route/target associations and return only sanitized facts.
 * A rejected read ends that operation; it never selects another transport or a UI fallback. */
export interface NativeApiReader {
  readonly port: NativeApiReadPort;
  readonly persona: NativePersonaReadPort;
  post(permalink: string): Promise<BrowserResult<NativeApiPost>>;
  profile(target: FollowBackTarget): Promise<BrowserResult<NativeApiProfile>>;
  parent(child: NativeApiPost): Promise<BrowserResult<NativeApiParent>>;
  incoming(card: ReplyCard, includeOwnReplies: boolean): Promise<BrowserResult<NativeApiIncoming>>;
  /** Complete thread inventory before absence may authorize a reply, including owner descendants
   * addressed to the target author. Unsupported continuation is incomplete, never an empty inventory. */
  ownRepliesTo(target: NativeApiPost): Promise<BrowserResult<readonly NativeApiPost[]>>;
  /** Exact permission and friction proof; missing values block instead of becoming ready. */
  repostState(target: NativeApiPost): Promise<BrowserResult<"ready" | "already">>;
  /** Read-only canonical child/owner/text/time/parent proof, shared with persistedReply.
   * The effect producer also compares the returned media PK with its configure receipt. */
  replyReceipt(permalink: string, parent: NativeApiPost, text: string, since: number):
    Promise<BrowserResult<NativeApiPost>>;
}
