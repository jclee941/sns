import { isRecord as object, threadsId } from "../config/record";

/** Created only after the verified file was submitted and its configure response was observed. */
export interface PhotoDispatch {
  readonly version: 1;
  readonly source: "configure-response";
  readonly imageSha256: string;
  readonly postId: string;
  readonly permalink: string;
  readonly authorId: string;
  readonly attemptedAt: number;
}
export interface PhotoDispatchContext {
  readonly username: string;
  readonly browserUserId: string;
  readonly caption: string;
  readonly imageSha256: string;
}
/** Unsupported or ambiguous provider responses never become an asset binding. */
export function configuredPhoto(body: unknown, context: PhotoDispatchContext, attemptedAt: number): PhotoDispatch | null {
  if (!object(body) || body["status"] !== "ok" || !object(body["media"])) return null;
  const media = body["media"], user = media["user"], caption = media["caption"];
  if (media["media_type"] !== 1 || !threadsId(media["fbid"]) || typeof media["code"] !== "string" ||
    !/^[\w-]+$/.test(media["code"]) || !object(user) || user["username"] !== context.username ||
    (user["pk"] ?? user["id"]) !== context.browserUserId || !object(caption) || caption["text"] !== context.caption) return null;
  return { version: 1, source: "configure-response", imageSha256: context.imageSha256,
    postId: media["fbid"], permalink: `https://www.threads.com/@${context.username}/post/${media["code"]}`,
    authorId: context.browserUserId, attemptedAt };
}
/** A hash echoed by a public DOM reader is not a configure-response binding. */
export function photoDispatchMatches(value: unknown, context: {
  readonly imageSha256: string;
  readonly authorId: string;
  readonly attemptedAt: number;
}): value is PhotoDispatch {
  return object(value) && value["version"] === 1 && value["source"] === "configure-response" &&
    /^[0-9a-f]{64}$/.test(context.imageSha256) && value["imageSha256"] === context.imageSha256 &&
    value["authorId"] === context.authorId && value["attemptedAt"] === context.attemptedAt &&
    threadsId(value["postId"]) && typeof value["permalink"] === "string" &&
    /^https:\/\/www\.threads\.com\/@[a-z0-9._]{1,30}\/post\/[\w-]+$/.test(value["permalink"]);
}
