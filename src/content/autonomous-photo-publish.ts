import { rm } from "node:fs/promises";
import { photoDispatchMatches } from "../engagement/photo-dispatch";
import type { PhotoDispatch } from "../engagement/photo-dispatch";
import { duplicatesPublishedText } from "./normal-posts";
import { admission, runtimeGate, viewerVerified } from "./autonomous-photo-policy";
import { browserStagePath, readPhotoBytes, stagePhoto } from "./autonomous-photo-media";
import { AutonomousPhotoError, fingerprint } from "./autonomous-photo-state";
import type { AutoDraft } from "./autonomous-photo-state";
import { photoAlreadyAttempted, prepareDraft, sourceCurrent } from "./autonomous-photo-source";
import { matchedPhotoReceipt, photoPermalink } from "./autonomous-photo-receipt";
import type { AutoChannel, AutoOutcome, AutoSession } from "./autonomous-photo-types";
import { kstDayIndex } from "../config/kst";

/** Late runtime, source, store, quota, viewer and byte checks bracket composer preparation and the durable reservation. */
async function gate(session: AutoSession, draft: AutoDraft, reserved = false): Promise<AutoOutcome | null> {
  const stopped = await runtimeGate(session);
  if (stopped !== null) return stopped;
  const snapshot = await session.store.read(), current = snapshot.drafts.find(candidate => candidate.id === draft.id);
  if (current === undefined || fingerprint(current) !== fingerprint(draft) || !sourceCurrent(draft, snapshot, session.runtime)) {
    return { status: "blocked", reason: "content_changed" };
  }
  const protectedMains = [...snapshot.protectedMains];
  if (reserved) {
    const index = protectedMains.indexOf(draft.main);
    if (index >= 0) protectedMains.splice(index, 1);
    const at = Date.parse(draft.mainAttemptedAt ?? "");
    if (kstDayIndex(at) !== kstDayIndex(session.ports.now())) {
      return { status: "blocked", reason: "reservation_day_changed" };
    }
  }
  const others = { drafts: snapshot.drafts.filter(candidate => candidate.id !== draft.id), protectedMains };
  const stop = admission(others, session.ports.now());
  if (stop !== null) return stop;
  const { media } = draft.autonomousPhoto;
  if (duplicatesPublishedText(draft.main, protectedMains) || photoAlreadyAttempted(others, media.sha256)) {
    return { status: "blocked", reason: "duplicate_publication" };
  }
  if (await readPhotoBytes(media) === null) return { status: "blocked", reason: "media_unverified" };
  if (draft.images.length > 0 && (draft.images[0] !== browserStagePath(session.runtime.paths.dataDir, media) ||
    await readPhotoBytes({ ...media, path: draft.images[0] ?? "" }) === null)) return { status: "blocked", reason: "media_unverified" };
  if (!await viewerVerified(session)) return { status: "blocked", reason: "identity_unverified" };
  return runtimeGate(session);
}
async function publishPrepared(session: AutoSession, draft: AutoDraft): Promise<AutoOutcome> {
  const { ports, runtime, store } = session, { media, account } = draft.autonomousPhoto;
  const before = await gate(session, draft);
  if (before !== null) return before;
  const imagePath = await stagePhoto(media, runtime.paths.dataDir);
  if (imagePath === null) return { status: "blocked", reason: "media_unverified" };
  let intent: AutoDraft | null = null;
  const recordDispatch = async (dispatch: PhotoDispatch): Promise<void> => {
    if (intent === null || intent["photoDispatch"] !== undefined ||
      !photoDispatchMatches(dispatch, { imageSha256: media.sha256, authorId: account.browserUserId,
        attemptedAt: Date.parse(intent.mainAttemptedAt ?? "") }) || !photoPermalink(account.username).test(dispatch.permalink)) {
      throw new AutonomousPhotoError("invalid_dispatch");
    }
    const next: AutoDraft = { ...intent, photoDispatch: dispatch };
    await store.save(next, intent);
    intent = next;
  };
  let channel: AutoChannel;
  try { channel = await ports.photo({ cdpUrl: runtime.paths.cdpUrl, username: account.username, browserUserId: account.browserUserId,
    caption: draft.main, imagePath, imageSha256: media.sha256, onDispatch: recordDispatch,
    sessionPath: runtime.env["SNS_WEB_SESSION_PATH"] ?? "/state/web-session-eunji.json" }); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    await rm(imagePath, { force: true });
    return { status: "blocked", reason: "browser_unavailable" };
  }
  try {
    try { await channel.prepare(); }
    catch (error) { if (!(error instanceof Error)) throw error; return { status: "blocked", reason: "prepare_failed" }; }
    const late = await gate(session, draft);
    if (late !== null) return late;
    if (await readPhotoBytes({ ...media, path: imagePath }) === null) return { status: "blocked", reason: "media_unverified" };
    const attemptedAt = ports.now();
    intent = { ...draft, status: "publishing", publishChannel: ports.transport ?? "browser",
      mainAttemptedAt: new Date(attemptedAt).toISOString(), images: [imagePath] };
    await store.save(intent, draft);
    const uncertain: AutoOutcome = { status: "uncertain", draftId: draft.id };
    try {
      if (await gate(session, intent, true) !== null) return uncertain;
      const result = await channel.submit(attemptedAt), receipt = matchedPhotoReceipt(intent, result, ports.now());
      if (receipt === null) return uncertain;
      const publishedAt = new Date(ports.now()).toISOString();
      await store.save({ ...intent, status: "published", mainId: receipt.id, mainPermalink: receipt.permalink,
        mainPublishedAt: publishedAt, publishedAt, photoReceipt: receipt }, intent);
      return { status: "published", draftId: draft.id, id: receipt.id, permalink: receipt.permalink, publishedAt };
    } catch (error) { if (!(error instanceof Error)) throw error; return uncertain; }
  } finally { try { await channel.close(); } finally { await rm(imagePath, { force: true }); } }
}
/** One real account lock spans all generation, preparation and submit work. Unknown attempts never become pristine again. */
export async function executeAutonomous(session: AutoSession): Promise<AutoOutcome> {
  if (!(await session.store.lock())) return { status: "busy" };
  try {
    const stop = await runtimeGate(session) ?? admission(await session.store.read(), session.ports.now());
    if (stop !== null) return stop;
    if (!await viewerVerified(session)) return { status: "blocked", reason: "identity_unverified" };
    const prepared = await prepareDraft(session, await session.store.read());
    if (!("autonomousPhoto" in prepared)) return prepared;
    return await publishPrepared(session, prepared);
  } finally { await session.store.unlock(); }
}
