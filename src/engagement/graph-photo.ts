import { isRecord as object, threadsId } from "../config/record";
import { graphTime, officialPermalink } from "./official-incoming";
import { graphStop, type createThreadsHttp, type GraphStop, type ThreadsPost } from "../integrations/threads-http";
import { isDeepStrictEqual } from "node:util";
export { graphStop, type GraphStop };

/** Known no-effect outcomes: the attempt stopped before `threads_publish`, so no post can exist. */
export const GRAPH_REFUSALS = ["graph_create_failed", "graph_container_error", "graph_container_expired",
  "graph_container_timeout", "graph_container_unreadable", "graph_rate_limit", "graph_restricted", "graph_admission_changed"] as const;
export type GraphRefusal = (typeof GRAPH_REFUSALS)[number];
type GraphContentBinding =
  | { readonly imageSha256: string; readonly imageSha256s?: readonly string[]; readonly textContentHash?: never }
  | { readonly imageSha256: null; readonly imageSha256s?: never; readonly textContentHash: string };
/** Reserved before the first Graph write: the exact preview content, app account and reservation time. */
export type GraphDispatch = GraphContentBinding & {
  readonly version: 1;
  readonly source: "graph-container";
  readonly appUserId: string;
  readonly attemptedAt: number;
  /** Recorded before `threads_publish`; a publish is never sent without it. */
  readonly containerId?: string;
  /** The `threads_publish` response, recorded before readback. */
  readonly mediaId?: string;
  /** Present only when the attempt stopped before `threads_publish`. */
  readonly refusal?: GraphRefusal;
  readonly childContainerIds?: readonly string[];
};
export type GraphBinding = GraphContentBinding & Pick<GraphDispatch, "appUserId" | "attemptedAt">;
/** The canonical own original read back through Graph; stored as the draft's photo receipt. */
export interface GraphObservation {
  readonly source: "threads-graph";
  readonly id: string;
  readonly permalink: string;
  readonly username: string;
  readonly mediaType: "TEXT" | "IMAGE" | "CAROUSEL_ALBUM";
  readonly imageCount?: number;
  readonly takenAt: number;
}
export interface GraphExpected { readonly username: string; readonly text: string; readonly attemptedAt: number; readonly now: number;
  readonly imageCount?: number; readonly textOnly?: boolean }
export type GraphResult =
  | { readonly kind: "published"; readonly observation: GraphObservation }
  | { readonly kind: "refused"; readonly reason: GraphRefusal; readonly stop: GraphStop | null }
  | { readonly kind: "uncertain"; readonly stop: GraphStop | null };
export type GraphHttp = Pick<ReturnType<typeof createThreadsHttp>, "createText" | "createImage" | "container" | "publish" | "post" | "ownPosts"> &
  Partial<Pick<ReturnType<typeof createThreadsHttp>, "createCarousel" | "carouselPost">>;
export type GraphAttempt = { readonly text: string; readonly username: string; readonly dispatch: GraphDispatch } &
  ({ readonly imageUrl: string; readonly imageUrls: readonly string[]; readonly topicTag?: string } |
    { readonly imageUrl: null; readonly imageUrls?: never; readonly topicTag?: string } |
    { readonly imageUrl: string; readonly imageUrls?: never; readonly topicTag?: never });
export interface GraphPorts {
  readonly http: GraphHttp;
  /** Durably saves the advanced dispatch; a failure stops the attempt before the next provider call. */
  readonly record: (dispatch: GraphDispatch) => Promise<void>;
  readonly wait: (milliseconds: number) => Promise<void>;
  readonly now: () => number;
  /** A long carousel preparation must not carry an expired owner/window admission into publication. */
  readonly beforePublish?: () => Promise<boolean>;
}

const KEYS = ["version", "source", "imageSha256", "textContentHash", "appUserId", "attemptedAt", "containerId", "mediaId", "refusal", "imageSha256s", "childContainerIds"];
const POLL_MS = 5_000, MAX_POLLS = 36, SKEW_MS = 5_000, FUTURE_MS = 60_000, PAGE_SIZE = 50, MAX_PAGES = 4;
/** Graph timestamps have second precision; the post cannot predate the reservation beyond that and clock skew. */
const earliest = (attemptedAt: number): number => Math.floor(attemptedAt / 1000) * 1000 - SKEW_MS;
const refusalOf = (value: unknown): GraphRefusal | null => GRAPH_REFUSALS.find(reason => reason === value) ?? null;

export function graphDispatchMatches(value: unknown, expected: GraphBinding): value is GraphDispatch {
  if (!object(value)) return false;
  const hashes = value["imageSha256s"], children = value["childContainerIds"];
  return object(value) && Object.keys(value).every(key => KEYS.includes(key)) && value["version"] === 1 &&
    value["source"] === "graph-container" &&
    (expected.imageSha256 === null ? /^[0-9a-f]{64}$/.test(expected.textContentHash) : /^[0-9a-f]{64}$/.test(expected.imageSha256)) &&
    value["textContentHash"] === expected.textContentHash &&
    value["imageSha256"] === expected.imageSha256 && value["appUserId"] === expected.appUserId &&
    (value["imageSha256s"] === undefined ? expected.imageSha256s === undefined :
      Array.isArray(value["imageSha256s"]) && value["imageSha256s"].length >= 3 && value["imageSha256s"].length <= 7 &&
      value["imageSha256s"].every(hash => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) &&
      value["imageSha256s"][0] === value["imageSha256"] &&
      isDeepStrictEqual(value["imageSha256s"], expected.imageSha256s)) &&
    (value["childContainerIds"] === undefined || Array.isArray(value["imageSha256s"]) && Array.isArray(value["childContainerIds"]) &&
      value["childContainerIds"].every(threadsId) && new Set(value["childContainerIds"]).size === value["childContainerIds"].length &&
      value["childContainerIds"].length <= value["imageSha256s"].length) &&
    (hashes === undefined || value["containerId"] === undefined ||
      Array.isArray(children) && Array.isArray(hashes) && children.length === hashes.length) &&
    value["attemptedAt"] === expected.attemptedAt && (value["containerId"] === undefined || threadsId(value["containerId"])) &&
    (value["mediaId"] === undefined || (threadsId(value["mediaId"]) && value["containerId"] !== undefined && value["refusal"] === undefined)) &&
    (value["refusal"] === undefined || refusalOf(value["refusal"]) !== null);
}
/** Store monotonicity: the dispatch is written with the reservation, then container, media and refusal are each set at most once. */
export function graphDispatchAdvances(previous: Readonly<Record<string, unknown>>, next: Readonly<Record<string, unknown>>): boolean {
  const before = previous["graphDispatch"], after = next["graphDispatch"];
  if (before === undefined) return after === undefined || previous["status"] === "draft";
  return object(before) && object(after) && KEYS.every(key => {
    const a = before[key], b = after[key];
    return a === undefined || (key === "childContainerIds" ? Array.isArray(a) && Array.isArray(b) &&
      a.every((id, index) => b[index] === id) : isDeepStrictEqual(a, b));
  });
}
/** The refusal of a reserved Graph attempt that never reached `threads_publish`, or null. */
export function graphRefusalOf(draft: Readonly<Record<string, unknown>>): GraphRefusal | null {
  const dispatch = draft["graphDispatch"];
  return draft["publishChannel"] === "graph" && draft["status"] === "publishing" && object(dispatch) ? refusalOf(dispatch["refusal"]) : null;
}

/** The exact own original: bound owner and media kind, exact text, canonical permalink and reservation time. */
function graphObservation(post: ThreadsPost, expected: GraphExpected): GraphObservation | null {
  const permalink = officialPermalink(post), takenAt = graphTime(post.timestamp);
  const carousel = expected.imageCount !== undefined;
  const mediaType = expected.textOnly ? "TEXT" : carousel ? "CAROUSEL_ALBUM" : "IMAGE";
  // Container creation sends `media_type=TEXT`, while Graph post readback returns `TEXT_POST` (or `TEXT`).
  const matchesMediaType = expected.textOnly
    ? post.media_type === "TEXT_POST" || post.media_type === "TEXT"
    : post.media_type === mediaType;
  return permalink !== null && post.username?.toLowerCase() === expected.username &&
    matchesMediaType &&
    (!carousel || post.children?.length === expected.imageCount && post.children.every(child => child.media_type === "IMAGE") &&
      new Set(post.children.map(child => child.id)).size === post.children.length) &&
    post.text === expected.text && post.is_reply !== true && takenAt !== null && takenAt >= earliest(expected.attemptedAt) &&
    takenAt <= expected.now + FUTURE_MS
    ? { source: "threads-graph", id: post.id, permalink, username: expected.username,
      mediaType, takenAt, ...(carousel ? { imageCount: expected.imageCount } : {}) } : null;
}
/** A stored Graph publication: the reserved binding names the published media and the receipt is that exact readback. */
export function graphPublished(draft: Readonly<Record<string, unknown>>,
  expected: GraphBinding & { readonly username: string; readonly publishedAt: number }): boolean {
  const dispatch = draft["graphDispatch"], receipt = draft["photoReceipt"];
  return graphDispatchMatches(dispatch, expected) && dispatch.refusal === undefined && dispatch.mediaId === draft["mainId"] &&
    object(receipt) && Object.keys(receipt).length === (expected.imageSha256s === undefined ? 6 : 7) && receipt["source"] === "threads-graph" &&
    receipt["id"] === draft["mainId"] && receipt["permalink"] === draft["mainPermalink"] && receipt["username"] === expected.username &&
    receipt["mediaType"] === (expected.imageSha256 === null ? "TEXT" : expected.imageSha256s === undefined ? "IMAGE" : "CAROUSEL_ALBUM") &&
    (expected.imageSha256s === undefined || receipt["imageCount"] === expected.imageSha256s.length) &&
    typeof receipt["takenAt"] === "number" && Number.isSafeInteger(receipt["takenAt"]) &&
    receipt["takenAt"] >= earliest(expected.attemptedAt) && receipt["takenAt"] <= expected.publishedAt + FUTURE_MS;
}

function refused(reason: GraphRefusal, stop: GraphStop | null): GraphResult {
  if (stop === null) return { kind: "refused", reason, stop };
  switch (stop.kind) {
    case "rate_limit": return { kind: "refused", reason: "graph_rate_limit", stop };
    case "restricted": return { kind: "refused", reason: "graph_restricted", stop };
    default: { const impossible: never = stop; return impossible; }
  }
}
/** Bounded wait for the container built from the one-time URL; null once it is ready to publish. */
async function finished(containerId: string, ports: GraphPorts): Promise<GraphResult | null> {
  for (let poll = 1; ; poll++) {
    const state = await ports.http.container(containerId);
    if (state.status !== "ok") return refused("graph_container_unreadable", graphStop(state, ports.now()));
    switch (state.value.status) {
      case "FINISHED": return null;
      case "ERROR": return refused("graph_container_error", null);
      case "EXPIRED": return refused("graph_container_expired", null);
      // Only `threads_publish` publishes a container, and this attempt has not sent it: an unknown effect.
      case "PUBLISHED": return { kind: "uncertain", stop: null };
      case "IN_PROGRESS":
        if (poll >= MAX_POLLS) return refused("graph_container_timeout", null);
        await ports.wait(POLL_MS);
        break;
      default: { const impossible: never = state.value.status; throw new TypeError(`Unknown container status: ${String(impossible)}`); }
    }
  }
}

/** One attempt after the caller's durable reservation. Every stop before `threads_publish` is a known no-effect refusal; the publish
 * is sent at most once, and after it only the exact readback proves the post. */
export async function publishGraphOriginal(attempt: GraphAttempt, ports: GraphPorts): Promise<GraphResult> {
  let dispatch = attempt.dispatch;
  let created;
  if (attempt.imageUrls !== undefined) {
    if (ports.http.createCarousel === undefined || ports.http.carouselPost === undefined ||
      attempt.imageUrls.length !== dispatch.imageSha256s?.length) return refused("graph_create_failed", null);
    const children: string[] = [];
    for (const imageUrl of attempt.imageUrls) {
      const child = await ports.http.createImage({ text: "", imageUrl, carouselItem: true });
      if (child.status !== "ok") return refused("graph_create_failed", graphStop(child, ports.now()));
      children.push(child.value.id);
      dispatch = { ...dispatch, childContainerIds: [...children] };
      await ports.record(dispatch);
      const stopped = await finished(child.value.id, ports);
      if (stopped !== null) return stopped;
    }
    created = await ports.http.createCarousel({ text: attempt.text, children,
      ...(attempt.topicTag === undefined ? {} : { topicTag: attempt.topicTag }) });
  } else created = attempt.imageUrl === null
    ? await ports.http.createText({ text: attempt.text, ...(attempt.topicTag === undefined ? {} : { topicTag: attempt.topicTag }) })
    : await ports.http.createImage({ text: attempt.text, imageUrl: attempt.imageUrl });
  if (created.status !== "ok") return refused("graph_create_failed", graphStop(created, ports.now()));
  const containerId = created.value.id;
  await ports.record({ ...dispatch, containerId });
  const stopped = await finished(containerId, ports);
  if (stopped !== null) return stopped;
  if (ports.beforePublish !== undefined && !(await ports.beforePublish())) return refused("graph_admission_changed", null);
  const sent = await ports.http.publish(containerId);
  if (sent.status !== "ok") return { kind: "uncertain", stop: graphStop(sent, ports.now()) };
  await ports.record({ ...dispatch, containerId, mediaId: sent.value.id });
  const post = await (attempt.imageUrls === undefined ? ports.http.post(sent.value.id) : ports.http.carouselPost!(sent.value.id));
  if (post.status !== "ok") return { kind: "uncertain", stop: graphStop(post, ports.now()) };
  const observation = graphObservation(post.value, { username: attempt.username, text: attempt.text,
    attemptedAt: attempt.dispatch.attemptedAt, now: ports.now(), textOnly: attempt.imageUrl === null,
    ...(attempt.imageUrls === undefined ? {} : { imageCount: attempt.imageUrls.length }) });
  return observation === null ? { kind: "uncertain", stop: null } : { kind: "published", observation };
}

/** Read-only reconciliation: the recorded media alone, or else exactly one matching own post in a complete scan since the reservation. */
export async function findGraphOriginal(http: GraphHttp, expected: GraphExpected & { readonly mediaId?: string },
  onStop?: (stop: GraphStop) => void): Promise<GraphObservation | null> {
  let id = expected.mediaId;
  // Without the exact publish receipt a carousel cannot be identified from its caption alone.
  if (expected.imageCount !== undefined && (id === undefined || http.carouselPost === undefined)) return null;
  if (id === undefined) {
    const found = new Set<string>();
    let after: string | undefined, complete = false;
    for (let page = 0; page < MAX_PAGES && !complete; page++) {
      const listed = await http.ownPosts(PAGE_SIZE, after);
      if (listed.status !== "ok") {
        const stop = graphStop(listed, expected.now);
        if (stop !== null) onStop?.(stop);
        return null;
      }
      for (const post of listed.value.data) if (graphObservation(post, expected) !== null) found.add(post.id);
      after = listed.value.after;
      complete = after === undefined || listed.value.data.length === 0 ||
        listed.value.data.some(post => (graphTime(post.timestamp) ?? 0) < earliest(expected.attemptedAt));
    }
    if (!complete || found.size !== 1) return null;
    [id] = found;
  }
  if (id === undefined) return null;
  const fresh = await (expected.imageCount === undefined ? http.post(id) : http.carouselPost!(id));
  if (fresh.status !== "ok") {
    const stop = graphStop(fresh, expected.now);
    if (stop !== null) onStop?.(stop);
    return null;
  }
  return graphObservation(fresh.value, expected);
}
