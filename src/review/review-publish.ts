import { createHash } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { currentPhotoGeneration, planNormalPost } from "../content/normal-posts";
import type { NormalDraft } from "../content/normal-posts";
import { dailyPostGate } from "../content/invitation-photo";
import { cardPublishLimit, DAILY_LIFE_THEME } from "../content/card-news-policy";
import { DEAL_THEME } from "../content/deal-source";
import { sourceAlreadyUsed } from "../content/autonomous-photo-state";
import { verifyReviewMedia } from "./review";
import type { ReviewMedia, ReviewPublication } from "./review";
import { parseReceipt, publishedDraft } from "./review-receipts";
import { photoDispatchMatches } from "../engagement/photo-dispatch";
import type { PhotoDispatch } from "../engagement/photo-dispatch";
import { executeGraphApproved } from "./graph-publish";
import {
  ApprovedPublishError, authorize, cardAdmission, gate, graphHoldOf, holdOf, refusing, resolveReviewRuntime,
  settled, stagePathOf, storeOf,
} from "./publish-runtime";
import type { Outcome, PublishPorts, Session } from "./publish-runtime";
export {
  ApprovedPublishError, authorize, authorizeGraph, cardAdmission, gate, graphHoldOf, holdOf, refusing,
  resolveReviewRuntime, REVIEW_RUNTIME_PATHS, settled, stagePathOf, storeOf,
} from "./publish-runtime";
export type {
  Hold, NormalStore, Outcome, PublishPorts, PublishRefusal, ResolvedRuntime, RuntimePaths, Session, StageMedia,
} from "./publish-runtime";

function isMissing(error: unknown): boolean { return error instanceof Error && "code" in error && error.code === "ENOENT"; }
/** Copies the exact approved bytes (hash checked on the bytes written) to the deterministic stage path; shared copies are browser-readable. */
async function stageCopy(media: ReviewMedia, target: string, shared: boolean): Promise<boolean> {
  let bytes: Uint8Array;
  try { bytes = await readFile(media.path); } catch (error) { if (isMissing(error)) return false; throw error; }
  if (createHash("sha256").update(bytes).digest("hex") !== media.sha256) return false;
  const [directoryMode, fileMode] = shared ? [0o755, 0o644] : [0o700, 0o600];
  await mkdir(dirname(target), { recursive: true, mode: directoryMode });
  if (shared) await chmod(dirname(target), directoryMode);
  await writeFileAtomic(target, bytes, { mode: fileMode, exactMode: shared });
  return true;
}

/** Read-only: validates the stored approval, holds and private source bytes; zero browser, upload or staging. */
async function plan(id: string, ports: PublishPorts): Promise<Outcome> {
  const runtime = await resolveReviewRuntime(ports);
  const snapshot = await storeOf(runtime).read();
  const { draft, publication } = authorize(snapshot, id, runtime.review);
  const done = settled(draft, publication);
  if (done !== null) return done;
  const cardStop = cardAdmission(runtime, draft, ports.now(), ports.processEnv);
  if (cardStop !== null) return cardStop;
  if (!currentPhotoGeneration(draft)) return { status: "refused", reason: "invalid_record" };
  const pending = planNormalPost(snapshot, runtime.persona);
  if (pending.status === "unresolved") return { status: "unresolved", draftId: pending.draftId };
  const hold = (publication.slides === undefined && draft.normalTheme !== DEAL_THEME ? holdOf : graphHoldOf)(runtime.env, ports.processEnv, ports.now());
  if (hold !== null) return hold;
  if (runtime.persona === "eunji" && sourceAlreadyUsed(snapshot, id))
    return { status: "no_action", reason: "source_already_used" };
  if (runtime.persona === "eunji" && dailyPostGate(snapshot, ports.now(),
    { draft, candidates: cardPublishLimit(runtime.env) }) !== null)
    return { status: "no_action", reason: "daily_cap_reached" };
  const media = publication.media, stagePath = stagePathOf(ports.stageRoot, publication, ports.sharedStage === true);
  const planned = { status: "planned", kind: publication.kind, draftId: id, approvalHash: publication.approvalHash, deployment: runtime.paths.deployment } as const;
  if (media === null || stagePath === null) return { ...planned, media: null };
  for (const image of publication.slides ?? [media])
    if (!(await verifyReviewMedia(image))) return { status: "blocked", draftId: id, reason: "media_unverified" };
  if (draft.normalTheme === "card-news" || publication.slides !== undefined)
    throw new ApprovedPublishError("carousel_requires_graph");
  return { ...planned, media: { sourcePath: media.path, sha256: media.sha256, mimeType: media.mimeType, stagePath } };
}

interface Channel { prepare(): Promise<void>; submit(attemptedAt: number): Promise<unknown>; close(): Promise<void> }
async function openChannel({ runtime, ports }: Session, publication: ReviewPublication, imagePath: string | null,
  onDispatch: (dispatch: PhotoDispatch) => Promise<void>): Promise<Channel> {
  const { cdpUrl } = runtime.paths, { username, browserUserId } = publication.account;
  const sessionPath = runtime.env["SNS_WEB_SESSION_PATH"] ?? `/state/web-session-${runtime.persona}.json`;
  if (publication.kind === "text") {
    const publisher = await ports.text({ cdpUrl, loaderPath: runtime.loaderPath, expectedUsername: username,
      browserUserId, sessionPath });
    return { prepare: async () => undefined, submit: () => publisher.publish(publication.main), close: () => publisher.close() };
  }
  if (publication.media === null || imagePath === null) throw new ApprovedPublishError("invalid_record");
  const publisher = await ports.photo({ cdpUrl, username, browserUserId, caption: publication.main, imagePath,
    imageSha256: publication.media.sha256, onDispatch, sessionPath });
  return { prepare: async () => { await publisher.prepare(); }, submit: attemptedAt => publisher.submit(attemptedAt), close: () => publisher.close() };
}

/** One approved attempt. Everything after the durable reservation is unresolved on doubt: no reset, no resend. */
async function attempt(session: Session, id: string): Promise<Outcome> {
  const { runtime, store, ports } = session;
  const { draft, publication } = authorize(await store.read(), id, runtime.review);
  const done = settled(draft, publication);
  if (done !== null) return done;
  const imagePath = stagePathOf(ports.stageRoot, publication, ports.sharedStage === true);
  const stop = await gate(session, id, draft);
  if (stop !== null) return stop;
  if (publication.media !== null && imagePath !== null && !(await stageCopy(publication.media, imagePath, ports.sharedStage === true))) {
    return { status: "blocked", draftId: id, reason: "media_unverified" };
  }
  let channel: Channel;
  let intent: NormalDraft | null = null;
  const recordDispatch = async (dispatch: PhotoDispatch): Promise<void> => {
    if (intent === null || publication.media === null || !photoDispatchMatches(dispatch, {
      imageSha256: publication.media.sha256, authorId: publication.account.browserUserId,
      attemptedAt: Date.parse(intent.mainAttemptedAt ?? ""),
    })) throw new ApprovedPublishError("invalid_record");
    const next = { ...intent, photoDispatch: dispatch };
    await store.save(next, intent);
    intent = next;
  };
  try { channel = await openChannel(session, publication, imagePath, recordDispatch); }
  catch (error) { if (!(error instanceof Error) || error instanceof ApprovedPublishError) throw error; return { status: "blocked", draftId: id, reason: "browser_unavailable" }; }
  try {
    try { await channel.prepare(); }
    catch (error) { if (!(error instanceof Error)) throw error; return { status: "blocked", draftId: id, reason: "prepare_failed" }; }
    const late = await gate(session, id, draft);
    if (late !== null) return late;
    const attemptedAt = ports.now();
    intent = { ...draft, status: "publishing", publishChannel: ports.publishTransport ?? "browser", mainAttemptedAt: new Date(attemptedAt).toISOString(),
      ownerApprovalHash: publication.approvalHash, ...(imagePath === null ? {} : { images: [imagePath] }) };
    await store.save(intent, draft);
    const uncertain: Outcome = { status: "uncertain", draftId: id };
    let result: unknown;
    try { result = await channel.submit(attemptedAt); } catch (error) { if (!(error instanceof Error)) throw error; return uncertain; }
    const receipt = parseReceipt(publication, result, attemptedAt, ports.now(), intent.photoDispatch);
    if (receipt === null) return uncertain;
    try { await store.save(publishedDraft(intent, receipt), intent); } catch (error) { if (!(error instanceof Error)) throw error; return uncertain; }
    return { status: "published", draftId: id, ...receipt };
  } finally { await channel.close(); }
}

async function execute(id: string, ports: PublishPorts): Promise<Outcome> {
  const runtime = await resolveReviewRuntime(ports), store = storeOf(runtime);
  const selected = authorize(await store.read(), id, runtime.review);
  // An approved daily-life post goes out through Graph like the automatic one,
  // so its post id is the one the AI-mention hide sweep reads.
  if (selected.publication.slides !== undefined || selected.draft.normalTheme === DAILY_LIFE_THEME || selected.draft.normalTheme === DEAL_THEME) {
    return executeGraphApproved(id, ports);
  }
  if (selected.draft.normalTheme === "card-news") throw new ApprovedPublishError("carousel_requires_graph");
  if (ports.publishTransport === "graph") throw new ApprovedPublishError("unsupported_transport");
  if (!(await store.lock())) return { status: "busy" };
  try { return await attempt({ runtime, store, ports }, id); } finally { await store.unlock(); }
}

export const planApproved = (id: string, ports: PublishPorts): Promise<Outcome> => refusing(() => plan(id, ports));
export const executeApproved = (id: string, ports: PublishPorts): Promise<Outcome> => refusing(() => execute(id, ports));
