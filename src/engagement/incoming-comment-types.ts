import type { BrowserResult, ReplyCard, ThreadsBrowser } from "./browser";
import type { IncomingCommentState } from "./browser-comments";
import type { ReciprocityStore } from "./reciprocity-journal";
import type { OfficialIncoming } from "./official-incoming";
import type { DiscoveryRow, DiscoveryStore } from "./incoming-discovery";
import type { Candidate } from "./incoming-candidates";
import type { IncomingReplyContext, IncomingReplyText } from "../content/incoming-reply";
import type { WebDiscoveryStore } from "./incoming-web-discovery";
import type { AiHideLedger } from "./ai-comment-hides";
import type { RecentOwnPosts } from "./recent-own-posts";

export type { IncomingReplyText } from "../content/incoming-reply";
export const INCOMING_START_WINDOW_MS = 360_000;
/** Seven serial 30s official requests (write, direct readback, five child pages), plus 30s to save and close. */
export const INCOMING_SETTLEMENT_MS = 240_000;
/** Scheduled native comments stop starting new work 45s after FIFO entry, not after CLI setup. */
export function scheduledCommentsStartBefore(now: number): number | undefined {
  const entered = Number(process.env.SNS_PUBLISH_ENTERED_AT);
  return Number.isSafeInteger(entered) && entered > 0 && entered <= now ? entered + 45_000 : undefined;
}
/** Domain port shared by the protected HTTP and explicitly selected existing-browser transports. */
export type IncomingWeb = ThreadsBrowser & {
  readonly incomingCommentState?: (card: ReplyCard) => Promise<BrowserResult<IncomingCommentState>>;
  readonly incomingRepliesPage?: (permalink: string, after: string | null) => Promise<BrowserResult<{
    readonly rows: readonly DiscoveryRow[]; readonly branches: readonly string[]; readonly after: string | null;
  }>>;
};
export interface IncomingCommentPorts {
  readonly recentOwn?: RecentOwnPosts;
  /** Null while the web provider is held or unavailable; comment likes exist only here. */
  readonly browser: IncomingWeb | null;
  /** Null without official credentials or while Graph is held. */
  readonly official?: OfficialIncoming | null;
  readonly officialWrites?: boolean;
  /** Select before reservation; omission preserves official-first reply routing. Ancillary Graph operations remain independent. */
  readonly replyTransport?: "graph" | "web";
  readonly store: ReciprocityStore;
  readonly discovery: DiscoveryStore;
  /** Authenticated webhook candidates. When present, this run targets them without broad polling. */
  readonly notifications?: readonly DiscoveryRow[];
  /** Only cards not reached in the original turn. No inventory scan or admission based on a cached hint. */
  readonly continuation?: readonly Candidate[];
  readonly saveUnvisited?: (rows: readonly Candidate[]) => Promise<void>;
  readonly webDiscovery?: WebDiscoveryStore;
  /** Owner 2026-11-19: AI-mentioning replies are hidden, and never liked or answered, only under these published daily-life
   * posts (Graph media id and permalink from the draft store). Absent or empty leaves every comment untouched. */
  readonly aiHide?: { readonly ledger: AiHideLedger; readonly posts: readonly { readonly id: string; readonly permalink: string }[] };
  readonly now: () => number;
  /** Absolute execution deadline, including lock wait and CLI setup. Only current receipt settlement may use its reserve. */
  readonly deadlineAt?: number;
  readonly startBefore?: number;
  readonly dealEvidence?: (parentPermalink: string) => Promise<IncomingReplyContext["deal"]>;
  readonly writeReply: (body: string, context: IncomingReplyContext) => Promise<IncomingReplyText>;
  readonly onGraphHold?: (retryAt: number) => Promise<void>;
  readonly onRestricted?: (reason: string) => Promise<void>;
}
