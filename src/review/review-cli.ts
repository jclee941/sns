import { isAbsolute, join, resolve } from "node:path";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { ReciprocityStateError } from "../engagement/reciprocity-journal";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { createNormalPostStore, NormalPostError } from "../content/normal-posts";
import type { NormalDraft } from "../content/normal-posts";
import { PersonaConfigError, resolveBrowserAccount } from "../config/personas";
import type { PersonaId } from "../config/personas";
import { cardTopicCandidate, offerableReviewCandidates, ReviewError, reviewAccountFromBinding, reviewBacklog } from "./review";
import type { ReviewBacklog } from "./review";
import type { PrivateContentDeps, PrivateTextMode } from "./review-content";
import { generateCandidate, offerCandidate } from "./review-generate";
import type { GenerateRequest, GenerateValue, ReviewContext } from "./review-generate";
import { bunPhotoService, PHOTO_SCENES } from "../integrations/image-gen";
import type { PhotoReference, PhotoScene } from "../integrations/image-gen";
import { operationMode } from "./review-policy";
import { defaultReviewTelegramTransport, hasCardDestination } from "./review-telegram";
import type { ReviewTelegramTransport } from "./review-telegram";
import { isSlackConfig } from "./slack";
import { load, ReviewCliError, reviewRuntimeFromEnv, reviewTargetConfig } from "./review-target-config";
export { cardTelegramConfig, load, ReviewCliError, reviewRuntimeFromEnv, reviewTargetConfig, slackTargetConfig, telegramConfig } from "./review-target-config";
import { readCardPerformance } from "../growth/card-performance";
import { GrowthDataError } from "../growth/growth";
import { EMPTY_STYLE_FEEDBACK, readStyleFeedback, type StyleFeedback } from "../growth/style-feedback";
import { writeFillerPost, writeReciprocityInvitation } from "../content/writer";
import { cardBackgroundBudget, CARD_PUBLIC_DATA_LOOKUP_MS, CardNewsError, generateCardNews } from "../content/card-news";
import type { CardConfig, CardGenerationPorts, CardMode, CardNews } from "../content/card-news";
import { publicDataSubject, type PublicDataKind } from "../content/card-news-public-data";
import { createPublicDataApi, readPublicDataKey } from "../integrations/public-data";
import { DEFAULT_CARD_SERIF_FONT } from "../content/card-news-render";
import { TrendsError } from "../content/card-news-trends";
import { cardAutoDailyEnabled, cardRequests, CardRequestError, processCardRequest, requestOwnerCard } from "./card-news-requests";
import type { OwnerCardRequestValue } from "./card-news-requests";
import { cardAutoPublishEnabled, cardPublicDataEnabled, cardTopicText, dailyAutoPublishEnabled, isPublicDataKind } from "../content/card-news-policy";
import { generateDailyLife, type DailyLifePost } from "../content/daily-life";
import { StoryError, storyTopic, writeStory } from "../content/story";
import { storyGrant } from "../content/story-policy";
import { generateTextStory, TextStoryError, type TextStoryPost } from "../content/text-story";
import { generateWebtoon, type WebtoonPost } from "../content/webtoon-generate";
import { isWebtoonDay, webtoonGrant } from "../content/webtoon-policy";
import { cardPublicationDay, dailyRefillOpen } from "../content/card-news-policy";
import type { NormalSnapshot } from "../content/normal-posts";
import { scheduledPreviewGrants, type PreviewGrants } from "./card-auto-preview";
import { dealAutoPublishEnabled, dealPriceChangedIds } from "../content/deal-publication-policy";
import { DEAL_THEME, DealError } from "../content/deal-source";
import { generateDealCard, type DealCard, type DealCopyOptions } from "../content/deal-card";
import { writeDealCaptionTail } from "../content/deal-copy-llm";
import type { DealProduct } from "../content/deal-source";
import { dealDailyEnabled, dealRequests, processDealRequest, requestOwnerDeal, type OwnerDealRequestValue } from "./deal-requests";
import type { ReviewAccount, ReviewMessageId } from "./review-types";

export interface ModelConfig { readonly apiKey: string; readonly llmBaseUrl?: string }
export interface ReviewCliPorts {
  readonly dataDir: string | undefined;
  readonly ambient: Readonly<Record<string, string | undefined>>;
  /** Authoritative SNS_ENV_PATH file (model-only worker config or the full runtime config for read commands). */
  readonly environment: () => Promise<Record<string, string>>;
  /** Separately mounted bot config; never merged into the environment file. */
  readonly telegramEnvironment: () => Promise<Record<string, string>>;
  readonly transport: ReviewTelegramTransport;
  readonly content: (model: ModelConfig) => PrivateContentDeps;
  readonly now: () => Date;
  readonly attemptId: () => string;
  /** Wait port for operator verbs that outwait a held account lock; defaults to a real delay. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly card?: typeof generateCardNews;
  readonly publicData?: CardGenerationPorts["publicData"];
  readonly deal?: (products: readonly DealProduct[], batchId: string, now: number, fontPath: string,
    serifFontPath: string, accountHandle: string, options?: DealCopyOptions) => Promise<DealCard>;
  readonly daily?: (snapshot: NormalSnapshot, now: number) => Promise<DailyLifePost>;
  readonly webtoon?: (snapshot: NormalSnapshot) => Promise<WebtoonPost>;
  readonly textStory?: (snapshot: NormalSnapshot) => Promise<TextStoryPost>;
  readonly story?: typeof writeStory;
}
export interface CandidateSummary {
  readonly id: string; readonly persona: PersonaId | null; readonly kind: "text" | "photo"; readonly main: string;
  readonly contentHash: string; readonly createdAt: string; readonly status: NormalDraft["status"];
  readonly media: { readonly path: string; readonly sha256: string; readonly mimeType: string; readonly referenceSha256: readonly string[] } | null;
  readonly delivery: { readonly state: string; readonly attemptId: string; readonly startedAt: string; readonly settledAt?: string; readonly messageId?: ReviewMessageId } | null;
  readonly approvalHash: string | null; readonly rejected: boolean;
  readonly candidate?: NormalDraft["cardCandidate"];
}
export type ReviewValue =
  | GenerateValue
  | OwnerCardRequestValue
  | OwnerDealRequestValue
  | ({ readonly status: "previewed"; readonly kind: "fiction" } & Awaited<ReturnType<typeof writeStory>>)
  | { readonly status: "sampled"; readonly out: string; readonly slides: readonly string[]; readonly captionPath: string;
    readonly topic: string; readonly imageProvenance: CardNews["provenance"] }
  | { readonly status: "no_action"; readonly reason: "daily_life_disabled" | "webtoon_disabled" | "webtoon_off_day" |
    "webtoon_outside_generation_window" | "text_story_disabled" | "text_story_outside_generation_window" | "scheduled_preview_disabled" }
  | { readonly status: "list"; readonly candidates: readonly CandidateSummary[] }
  | { readonly status: "status"; readonly persona: PersonaId; readonly username: string; readonly backlog: ReviewBacklog; readonly offerable: readonly string[] }
  | { readonly status: "error"; readonly reason: string };
export type ReviewRunResult = { readonly code: 0 | 1 | 75; readonly value: ReviewValue };
type Command =
  | { readonly command: "story-preview"; readonly topic?: string }
  | { readonly command: "card-news-sample"; readonly out: string; readonly mode: CardMode; readonly dataKind?: PublicDataKind }
  | { readonly command: "list" }
  | { readonly command: "status" }
  | { readonly command: "notify"; readonly id: string }
  | ({ readonly command: "request-card" } & ({ readonly topic: string } | { readonly dataKind: PublicDataKind }))
  | { readonly command: "request-deal" }
  | { readonly command: "generate"; readonly kind: "text" | "photo"; readonly mode: PrivateTextMode; readonly scene?: PhotoScene }
  | { readonly command: "generate"; readonly kind: "card-news"; readonly mode: CardMode; readonly queued?: boolean; readonly topic?: string }
  | { readonly command: "generate"; readonly kind: "deal"; readonly mode: CardMode; readonly queued?: boolean }
  | { readonly command: "generate"; readonly kind: "daily-life" }
  | { readonly command: "generate"; readonly kind: "webtoon" }
  | { readonly command: "generate"; readonly kind: "text-story" };

const defaults: ReviewCliPorts = {
  dataDir: process.env["SNS_DATA_DIR"], ambient: process.env, environment: () => readEnv(),
  telegramEnvironment: () => readEnv(process.env["SNS_REVIEW_SLACK_PATH"] || process.env["SNS_REVIEW_TELEGRAM_PATH"] || "/run/secrets/review-telegram/config"),
  transport: defaultReviewTelegramTransport,
  content: model => ({ writeFiller: writeFillerPost, writeInvitation: writeReciprocityInvitation, photo: bunPhotoService(model) }),
  now: () => new Date(), attemptId: () => `review-${crypto.randomUUID()}`,
};

function parseCommand(args: readonly string[]): Command {
  const invalid = new ReviewCliError("invalid_arguments");
  const { values, positionals, tokens } = parseArgs({ args: [...args], strict: true, allowPositionals: true, tokens: true, options: {
    kind: { type: "string" }, mode: { type: "string" }, scene: { type: "string" }, out: { type: "string" }, topic: { type: "string" },
    data: { type: "string" },
  } });
  const flags = tokens.filter(token => token.kind === "option").map(token => token.name);
  if (new Set(flags).size !== flags.length) throw invalid;
  const [command, id, ...rest] = positionals;
  switch (command) {
    case "story-preview": {
      if (id !== undefined || flags.some(flag => flag !== "topic")) throw invalid;
      if (values.topic === undefined) return { command };
      return { command, topic: storyTopic(values.topic) };
    }
    case "deal-tick":
      if (id !== undefined || flags.length > 0) throw invalid;
      return { command: "generate", kind: "deal", mode: "hot", queued: true };
    case "card-news-tick":
      if (id !== undefined || flags.length > 0) throw invalid;
      return { command: "generate", kind: "card-news", mode: "hot", queued: true };
    case "daily-tick":
      if (id !== undefined || flags.length > 0) throw invalid;
      return { command: "generate", kind: "daily-life" };
    case "webtoon-tick":
      if (id !== undefined || flags.length > 0) throw invalid;
      return { command: "generate", kind: "webtoon" };
    case "story-tick":
      if (id !== undefined || flags.length > 0) throw invalid;
      return { command: "generate", kind: "text-story" };
    case "card-news-sample":
      if (id !== undefined || !values.out || flags.some(flag => flag !== "out" && flag !== "mode" && flag !== "data") ||
        values.data !== undefined && (!isPublicDataKind(values.data) || values.mode === "tips") ||
        values.mode !== undefined && values.mode !== "hot" && values.mode !== "tips") throw invalid;
      return { command, out: resolve(values.out), mode: values.mode === "tips" ? "tips" : "hot",
        ...(isPublicDataKind(values.data) ? { dataKind: values.data } : {}) };
    case "list": case "status":
      if (id !== undefined || flags.length > 0) throw invalid;
      return command === "list" ? { command } : { command };
    case "request-deal":
      if (id !== undefined || flags.length > 0) throw invalid;
      return { command };
    case "request-card": {
      const topic = values.topic === undefined ? null : cardTopicText(values.topic);
      if (id !== undefined || flags.length !== 1) throw invalid;
      if (isPublicDataKind(values.data)) return { command, dataKind: values.data };
      if (topic === null) throw invalid;
      return { command, topic };
    }
    case "notify":
      if (id === undefined || rest.length > 0 || flags.length > 0 || !/^[\w-]+$/.test(id)) throw invalid;
      return { command, id };
    case "generate": {
      const kind = values.kind ?? "photo", mode = values.mode ?? "filler";
      if (values.data !== undefined) throw invalid;
      if (kind === "card-news" || kind === "deal") {
        if (id !== undefined || values.out !== undefined || values.scene !== undefined ||
          values.mode !== undefined && values.mode !== "hot" && values.mode !== "tips") throw invalid;
        if (values.topic === undefined) return { command, kind, mode: values.mode === "tips" ? "tips" : "hot" };
        const topic = cardTopicText(values.topic);
        if (kind !== "card-news" || values.mode === "tips" || topic === null) throw invalid;
        return { command, kind, mode: "hot", topic };
      }
      if (id !== undefined || values.out !== undefined || values.topic !== undefined || !["text", "photo", "card-news"].includes(kind) || (mode !== "filler" && mode !== "invitation")) throw invalid;
      const scene = PHOTO_SCENES.find(value => value === values.scene);
      if (values.scene !== undefined && (kind !== "photo" || scene === undefined)) throw invalid;
      return { command, kind: kind as "text" | "photo", mode, ...(scene === undefined ? {} : { scene }) };
    }
    default: throw invalid;
  }
}
function backlogLimit(env: Readonly<Record<string, string>>): number {
  const value = env["SNS_REVIEW_BACKLOG"] ?? "12";
  if (!/^[1-9]\d{0,3}$/.test(value)) throw new ReviewCliError("invalid_backlog");
  return Number(value);
}
function modelConfig(env: Readonly<Record<string, string>>): ModelConfig {
  const apiKey = env["CLIPROXY_API_KEY"], base = env["SNS_LLM_BASE_URL"];
  if (!apiKey) throw new ReviewCliError("model_config");
  return base ? { apiKey, llmBaseUrl: base } : { apiKey };
}
function cardRunConfig(env: Readonly<Record<string, string>>, ambient: ReviewCliPorts["ambient"], account: ReviewAccount, mode: CardMode): CardConfig {
  const fontPath = env["SNS_CARD_FONT_PATH"] ?? "/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf";
  const serifFontPath = env["SNS_CARD_SERIF_FONT_PATH"] ?? DEFAULT_CARD_SERIF_FONT;
  if (!isAbsolute(fontPath) || !isAbsolute(serifFontPath)) throw new ReviewCliError("model_config");
  return { ...modelConfig(env), model: env["SNS_CARD_LLM_MODEL"], fontPath, serifFontPath, accountId: account.id, accountHandle: account.username, mode,
    judgeModel: env["SNS_CARD_JUDGE_MODEL"], imageModel: env["SNS_CARD_IMAGE_MODEL"],
    backgroundBudgetMs: cardBackgroundBudget(ambient["SNS_CARD_BACKGROUND_BUDGET_MS"] ?? env["SNS_CARD_BACKGROUND_BUDGET_MS"]) };
}
function referenceConfig(env: Readonly<Record<string, string>>, persona: PersonaId): PhotoReference {
  const path = env["SNS_REVIEW_REFERENCE_IMAGE"], expectedSha256 = env["SNS_REVIEW_REFERENCE_SHA256"], mime = env["SNS_REVIEW_REFERENCE_MIME_TYPE"];
  if (!path || !expectedSha256 || (mime !== "image/jpeg" && mime !== "image/png")) throw new ReviewCliError("reference_config");
  return { persona, path, expectedSha256, mime };
}
function summarize(draft: NormalDraft): CandidateSummary | null {
  const review = draft.ownerReview, delivery = review?.delivery;
  if (review === undefined) return null;
  return {
    id: draft.id, persona: draft.persona ?? null, kind: review.kind, main: draft.main, contentHash: review.contentHash,
    createdAt: draft.createdAt, status: draft.status,
    media: review.media === null ? null : { path: review.media.path, sha256: review.media.sha256, mimeType: review.media.mimeType, referenceSha256: review.media.referenceSha256 },
    delivery: delivery === undefined ? null : { state: delivery.state, attemptId: delivery.attemptId, startedAt: delivery.startedAt, settledAt: delivery.settledAt, messageId: delivery.messageId },
    approvalHash: review.approval?.approvalHash ?? null, rejected: review.rejection !== undefined,
    ...(draft.cardCandidate === undefined ? {} : { candidate: draft.cardCandidate }),
  };
}
const succeeded = (value: ReviewValue): boolean =>
  ["requested", "generated", "offered", "no_action", "list", "status"].includes(value.status);

function loadStyleFeedback(dataDir: string, accountId: string | undefined, now: number): Promise<StyleFeedback> {
  if (accountId === undefined) return Promise.resolve(EMPTY_STYLE_FEEDBACK);
  return readStyleFeedback(dataDir, accountId, now).catch(error => {
    // Style feedback is only a structural rhythm hint: an unreadable checkpoint logs once and never blocks generation.
    if (!(error instanceof GrowthDataError)) throw error;
    console.error(JSON.stringify({ event: "style_feedback_unavailable", reason: error.reason }));
    return EMPTY_STYLE_FEEDBACK;
  });
}

/** Quality inspection only: no account/store/Telegram resolution, approval, runtime writes or publishing. */
function generateReviewCard(ports: ReviewCliPorts, config: CardConfig, previous: readonly string[], dataDir?: string): Promise<CardNews> {
  const generate = ports.card ?? generateCardNews;
  const resolvedDataDir = dataDir ?? ports.dataDir ?? DEFAULT_DATA_DIR;
  const loadPerformance = ports.card === undefined && config.accountId !== undefined && config.accountHandle !== undefined
    ? (now: number) => readCardPerformance(resolvedDataDir, config.accountId!, config.accountHandle!, now).catch(error => {
      // Weighting is only a tie-break hint: an unreadable record is reported and ranking proceeds by search traffic.
      if (!(error instanceof GrowthDataError)) throw error;
      console.error(JSON.stringify({ event: "card_performance_unavailable", reason: error.reason }));
      return {};
    })
    : undefined;
  const loadCardStyleFeedback = ports.card === undefined && config.accountId !== undefined
    ? (now: number) => loadStyleFeedback(resolvedDataDir, config.accountId, now).then(feedback => feedback.cardCaptionStyles)
    : undefined;
  if (config.requestedData === undefined) {
    return loadPerformance === undefined && loadCardStyleFeedback === undefined
      ? generate(config, previous)
      : generate(config, previous, {
        ...(loadPerformance === undefined ? {} : { loadPerformance }),
        ...(loadCardStyleFeedback === undefined ? {} : { loadStyleFeedback: loadCardStyleFeedback }),
      });
  }
  const now = () => ports.now().getTime();
  const publicData: NonNullable<CardGenerationPorts["publicData"]> = ports.publicData ?? ((kind, input) => {
    const key = readPublicDataKey();
    if (key === null) return Promise.resolve({ ok: false, reason: "key_missing" });
    return publicDataSubject(kind, { ...input,
      api: createPublicDataApi({ key, fetch, now, deadline: now() + CARD_PUBLIC_DATA_LOOKUP_MS }) });
  });
  return generate(config, previous, {
    publicData: (kind, input) => publicData(kind, { ...input, now: now() }),
    ...(loadPerformance === undefined ? {} : { loadPerformance }),
    ...(loadCardStyleFeedback === undefined ? {} : { loadStyleFeedback: loadCardStyleFeedback }),
  });
}

async function cardSample(out: string, mode: CardMode, ports: ReviewCliPorts, dataKind?: PublicDataKind): Promise<ReviewRunResult> {
  let file: Record<string, string>;
  try { file = await ports.environment(); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    if (ports.ambient["SNS_ENV_PATH"] !== undefined || !ports.ambient["CLIPROXY_API_KEY"])
      throw new ReviewCliError("config_unreadable");
    file = {};
  }
  const env = { ...file };
  for (const key of ["CLIPROXY_API_KEY", "SNS_LLM_BASE_URL", "SNS_CARD_LLM_MODEL", "SNS_CARD_JUDGE_MODEL", "SNS_CARD_IMAGE_MODEL", "SNS_CARD_FONT_PATH", "SNS_CARD_SERIF_FONT_PATH", "SNS_CARD_BACKGROUND_BUDGET_MS"]) {
    const value = ports.ambient[key];
    if (value !== undefined) env[key] = value;
  }
  const fontPath = env["SNS_CARD_FONT_PATH"] ?? "/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf";
  const serifFontPath = env["SNS_CARD_SERIF_FONT_PATH"] ?? DEFAULT_CARD_SERIF_FONT;
  if (!isAbsolute(fontPath) || !isAbsolute(serifFontPath)) throw new ReviewCliError("model_config");
  try {
    const entry = await lstat(out);
    if (!entry.isDirectory() || entry.isSymbolicLink() || (await readdir(out)).length !== 0)
      throw new ReviewCliError("invalid_arguments");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const card = await generateReviewCard(ports, { ...modelConfig(env), model: env["SNS_CARD_LLM_MODEL"], fontPath, serifFontPath, mode,
    judgeModel: env["SNS_CARD_JUDGE_MODEL"], imageModel: env["SNS_CARD_IMAGE_MODEL"],
    ...(dataKind === undefined ? {} : { requestedData: dataKind, publicDataUsed: new Set<string>() }),
    backgroundBudgetMs: cardBackgroundBudget(env["SNS_CARD_BACKGROUND_BUDGET_MS"]) }, []);
  await mkdir(out, { recursive: true, mode: 0o700 });
  const slides: string[] = [];
  for (const [index, image] of card.images.entries()) {
    const path = join(out, `${String(index + 1).padStart(2, "0")}.png`);
    await writeFile(path, image.bytes, { flag: "wx", mode: 0o600 });
    slides.push(path);
  }
  const captionPath = join(out, "caption.txt");
  await writeFile(captionPath, card.copy.caption + "\n", { flag: "wx", mode: 0o600 });
  return { code: 0, value: { status: "sampled", out, slides, captionPath, topic: card.copy.topic, imageProvenance: card.provenance } };
}

/** One invocation: read commands never lock or call a model; generate/notify validate private configuration first. */
export async function runReview(args: readonly string[], ports: ReviewCliPorts = defaults): Promise<ReviewRunResult> {
  let sample = args[0] === "card-news-sample";
  try {
    const parsed = parseCommand(args);
    sample = parsed.command === "card-news-sample";
    if (parsed.command === "card-news-sample") return await cardSample(parsed.out, parsed.mode, ports, parsed.dataKind);
    const env = await load(ports.environment, "config_unreadable");
    const dailyGenerationEnabled = (file: Readonly<Record<string, string>>) =>
      file["SNS_DAILY_LIFE"] === "true" && ports.ambient["SNS_DAILY_LIFE"] !== "false";
    if (operationMode(env, ports.ambient) !== "review") throw new ReviewCliError("review_mode_required");
    const { dataDir } = ports;
    if (dataDir === undefined || !isAbsolute(dataDir)) throw new ReviewCliError("data_dir_required");
    const binding = resolveBrowserAccount(env), account = reviewAccountFromBinding(binding, env["SNS_BROWSER_ACCOUNT_ID"]);
    if (parsed.command === "story-preview") {
      if (binding.persona !== "eunji") throw new ReviewCliError("review_mode_required");
      const story = await (ports.story ?? writeStory)(parsed.topic === undefined ? {} : { topic: parsed.topic });
      return { code: 0, value: { status: "previewed", kind: "fiction", ...story } };
    }
    const store = createNormalPostStore(dataDir, binding.accountId), backlog = backlogLimit(env);
    const finish = (value: ReviewValue): ReviewRunResult => ({ code: succeeded(value) ? 0 : 1, value });
    if (parsed.command === "list" || parsed.command === "status") {
      const snapshot = await store.read();
      if (parsed.command === "list") {
        const candidates = snapshot.drafts.flatMap(draft => summarize(draft) ?? []).toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
        return finish({ status: "list", candidates });
      }
      return finish({ status: "status", persona: binding.persona, username: binding.username, backlog: reviewBacklog(snapshot, binding.persona, backlog),
        offerable: offerableReviewCandidates(snapshot, binding.persona).map(draft => draft.id) });
    }
    if (parsed.command === "generate" && parsed.kind === "webtoon") {
      if (binding.persona !== "eunji" || !webtoonGrant("SNS_WEBTOON", env, ports.ambient))
        return finish({ status: "no_action", reason: "webtoon_disabled" });
      const now = ports.now().getTime();
      if (!isWebtoonDay(now)) return finish({ status: "no_action", reason: "webtoon_off_day" });
      if (now < Date.parse(`${cardPublicationDay(now)}T20:00:00+09:00`) || !dailyRefillOpen(now))
        return finish({ status: "no_action", reason: "webtoon_outside_generation_window" });
    }
    if (parsed.command === "generate" && parsed.kind === "text-story") {
      if (binding.persona !== "eunji" || !storyGrant("SNS_TEXT_STORY", env, ports.ambient))
        return finish({ status: "no_action", reason: "text_story_disabled" });
      const now = ports.now().getTime();
      if (now < Date.parse(`${cardPublicationDay(now)}T21:00:00+09:00`) || !dailyRefillOpen(now))
        return finish({ status: "no_action", reason: "text_story_outside_generation_window" });
    }
    const botFile = await load(ports.telegramEnvironment, "telegram_config");
    const isCard = parsed.command === "request-card" || parsed.command === "request-deal" ||
      (parsed.command === "generate" ?
      parsed.kind === "card-news" || parsed.kind === "deal" || parsed.kind === "daily-life" || parsed.kind === "webtoon" ||
        parsed.kind === "text-story" :
      [(await store.read()).drafts.find(draft => draft.id === parsed.id)].some(draft => draft !== undefined && cardTopicCandidate(draft)));
    const telegram = reviewTargetConfig(botFile, env, isCard);
    if (!isSlackConfig(telegram) && isCard && telegram.chatId !== env["SNS_REVIEW_CHAT_ID"]) throw new ReviewCliError("telegram_config");
    // A generator can only restrict what the publisher plans to send. Owner-requested review remains independent.
    const previewPlan = async (): Promise<PreviewGrants> => {
      const plan = await scheduledPreviewGrants(dataDir, account);
      const file = {
        SNS_CARD_AUTO_PUBLISH: String(plan?.card === true), SNS_DEAL_AUTO_PUBLISH: String(plan?.deal === true),
        SNS_DAILY_AUTO_PUBLISH: String(plan?.daily === true), SNS_WEBTOON_AUTO_PUBLISH: String(plan?.webtoon === true),
        SNS_TEXT_STORY_AUTO_PUBLISH: String(plan?.story === true),
      };
      return { card: cardAutoPublishEnabled(file, ports.ambient), deal: dealAutoPublishEnabled(file, ports.ambient),
        daily: dailyAutoPublishEnabled(file, ports.ambient), webtoon: webtoonGrant("SNS_WEBTOON_AUTO_PUBLISH", file, ports.ambient),
        story: storyGrant("SNS_TEXT_STORY_AUTO_PUBLISH", file, ports.ambient) };
    };
    const ctx: ReviewContext = { persona: binding.persona, account, store, dataDir, telegram, transport: ports.transport,
      now: ports.now, attemptId: ports.attemptId, ...(ports.sleep === undefined ? {} : { sleep: ports.sleep }),
      ...(isCard ? { previewPlan } : {}) };
    if (parsed.command === "request-card" || parsed.command === "request-deal") {
      const enabledKey = parsed.command === "request-deal" ? "SNS_DEAL_ENABLED" : "SNS_CARD_NEWS_ENABLED";
      if (binding.persona !== "eunji" || env[enabledKey] !== "true" || ports.ambient[enabledKey] === "false" ||
        !hasCardDestination(telegram)) throw new ReviewCliError("review_mode_required");
      const runtime = reviewRuntimeFromEnv(env, account, telegram);
      const requested = parsed.command === "request-deal"
        ? await requestOwnerDeal(dealRequests(dataDir, runtime), store, ports.now().getTime(), ports.sleep,
          await dealPriceChangedIds(dataDir))
        : await requestOwnerCard(cardRequests(dataDir, runtime), store,
          "topic" in parsed ? parsed.topic : { dataKind: parsed.dataKind }, ports.now().getTime(), ports.sleep);
      return requested.status === "busy" ? { code: 75, value: requested } : finish(requested);
    }
    if (parsed.command === "notify") return finish(await offerCandidate(ctx, parsed.id));
    const plan = isCard ? await previewPlan() : null;
    if ((parsed.kind === "webtoon" && !plan?.webtoon) || (parsed.kind === "text-story" && !plan?.story))
      return finish({ status: "no_action", reason: "scheduled_preview_disabled" });
    if (parsed.kind === "webtoon") {
      const result = await generateCandidate(ctx, { kind: "webtoon", backlog, generate: async snapshot => {
        if (ports.webtoon !== undefined) return ports.webtoon(snapshot);
        const now = ports.now().getTime();
        const feedback = await loadStyleFeedback(dataDir, account.id, now);
        return generateWebtoon(snapshot, { dataDir, env, now },
          feedback.storyStyles.length > 0 ? { topStyles: feedback.storyStyles } : {});
      } });
      return result.status === "busy" ? { code: 75, value: result } : finish(result);
    }
    if (parsed.kind === "text-story") {
      const result = await generateCandidate(ctx, { kind: "text-story", backlog, generate: async snapshot => {
        if (ports.textStory !== undefined) return ports.textStory(snapshot);
        const now = ports.now().getTime();
        const feedback = await loadStyleFeedback(dataDir, account.id, now);
        return generateTextStory(snapshot, { env, now },
          feedback.storyStyles.length > 0 ? { topStyles: feedback.storyStyles } : {});
      } });
      return result.status === "busy" ? { code: 75, value: result } : finish(result);
    }
    if (parsed.kind === "daily-life") {
      // SNS_DAILY_LIFE=true in the generator runtime file; ambient may only disable.
      if (binding.persona !== "eunji" || !dailyGenerationEnabled(env))
        return finish({ status: "no_action", reason: "daily_life_disabled" });
      if (!plan?.daily) return finish({ status: "no_action", reason: "scheduled_preview_disabled" });
      if (!hasCardDestination(telegram)) throw new ReviewCliError(isSlackConfig(telegram) ? "slack_config" : "telegram_config");
      modelConfig(env);
      const result = await generateCandidate(ctx, { kind: "daily-life", backlog, generate: snapshot =>
        (ports.daily ?? ((current, now) => generateDailyLife(current, now, env)))(snapshot, ports.now().getTime()) });
      return result.status === "busy" ? { code: 75, value: result } : finish(result);
    }
    if (parsed.kind === "deal" || parsed.kind === "card-news" && parsed.queued && env["SNS_DEAL_ENABLED"] === "true" &&
      !(await Bun.file(ports.ambient["SNS_DEAL_LANE_MARKER"] ?? env["SNS_DEAL_LANE_MARKER"] ?? "/locks/deal-generate.enabled").exists())) {
      if (binding.persona !== "eunji" || env["SNS_DEAL_ENABLED"] !== "true" || ports.ambient["SNS_DEAL_ENABLED"] === "false")
        throw new ReviewCliError("review_mode_required");
      const generate = (requestId?: string) => generateCandidate(ctx, { kind: "deal", backlog,
        ...(requestId === undefined ? {} : { requestId }), generate: async (products, batchId, candidateAt, recentCaptions) => {
          const fontPath = env["SNS_CARD_FONT_PATH"] ?? "/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf";
          const serifFontPath = env["SNS_CARD_SERIF_FONT_PATH"] ?? DEFAULT_CARD_SERIF_FONT;
          if (ports.deal !== undefined) {
            return ports.deal(products, batchId, candidateAt, fontPath, serifFontPath, account.username,
              recentCaptions?.length ? { recentCaptions } : undefined);
          }
          const feedback = await loadStyleFeedback(dataDir, account.id, candidateAt);
          const tail = products.length === 1
            ? await writeDealCaptionTail({
              product: products[0]!,
              batchId,
              recentCaptions,
              ...(feedback.dealCaptionStyles.length > 0 ? { topStyles: feedback.dealCaptionStyles } : {}),
            }, { env })
            : null;
          return generateDealCard(products, batchId, candidateAt, fontPath, serifFontPath, account.username, undefined, {
            ...(recentCaptions?.length ? { recentCaptions } : {}),
            ...(tail === null ? {} : { tail }),
          });
        } });
      if (parsed.kind === "deal" && !parsed.queued) return finish(await generate());
      if (!hasCardDestination(telegram)) throw new ReviewCliError(isSlackConfig(telegram) ? "slack_config" : "telegram_config");
      const runtime = reviewRuntimeFromEnv(env, account, telegram);
      const result = await processDealRequest({ dataDir, store, runtime, telegram, transport: ports.transport,
        now: () => ports.now().getTime(), automaticDaily: plan?.deal === true && dealDailyEnabled(env, ports.ambient), sleep: ports.sleep, generate });
      if (parsed.kind === "deal" || result.status !== "no_action" || result.reason !== "no_deal_request")
        return result.status === "busy" ? { ...finish(result), code: 75 } : finish(result);
      // The same minute job drains deal requests before its existing card-news request flow.
      if (env["SNS_CARD_NEWS_ENABLED"] !== "true") return finish(result);
    }
    if (parsed.kind === "card-news") {
      if (binding.persona !== "eunji" || env["SNS_CARD_NEWS_ENABLED"] !== "true" || ports.ambient["SNS_CARD_NEWS_ENABLED"] === "false")
        throw new ReviewCliError("review_mode_required");
      if (!hasCardDestination(telegram)) throw new ReviewCliError(isSlackConfig(telegram) ? "slack_config" : "telegram_config");
      const generate = async (requestId?: string, requestedTopic = parsed.topic, dataKind?: PublicDataKind): Promise<GenerateValue> => {
        const config = { ...cardRunConfig(env, ports.ambient, account, parsed.mode), ...(requestedTopic === undefined ? {} : { requestedTopic }) };
        return generateCandidate(ctx, { kind: "card-news", backlog, candidates: env["SNS_CARD_NEWS_CANDIDATES"],
          ...(requestedTopic === undefined ? {} : { ownerRequested: true }),
          ...(requestId === undefined ? {} : { requestId }),
          ...(dataKind === undefined ? {} : { dataKind }),
          generate: (history, used) => generateReviewCard(ports,
            dataKind === undefined ? config : { ...config, requestedData: dataKind, publicDataUsed: used }, history, dataDir) });
      };
      if (!parsed.queued) return finish(await generate());
      const runtime = reviewRuntimeFromEnv(env, account, telegram);
      const tick = finish(await processCardRequest({ queue: cardRequests(dataDir, runtime), store, runtime, telegram,
        transport: ports.transport, now: () => ports.now().getTime(),
        automaticDaily: plan?.card === true && cardAutoDailyEnabled(env, ports.ambient), publicData: cardPublicDataEnabled(env, ports.ambient), generate }));
      // A busy store is retried next minute: EX_TEMPFAIL (75) is the scheduler's deferred code, not a failure.
      return tick.value.status === "busy" ? { ...tick, code: 75 } : tick;
    }
    if (env["SNS_CARD_NEWS_ENABLED"] === "true") throw new ReviewCliError("review_mode_required");
    const content = ports.content(modelConfig(env)), common = { mode: parsed.mode, backlog, content };
    const request: GenerateRequest = parsed.kind === "photo" ? { ...common, kind: "photo", reference: referenceConfig(env, binding.persona),
      ...(parsed.scene === undefined ? {} : { scene: parsed.scene }) } : { ...common, kind: "text" };
    return finish(await generateCandidate(ctx, request));
  } catch (error) {
    // Preserve the semantic error across a separately loaded module/realm, not only instanceof identity.
    let name = "NonError", message = typeof error === "string" ? error : "Non-Error value thrown", cardReason: unknown;
    try {
      if (typeof error === "object" && error !== null) {
        const detail = error as Record<string, unknown>;
        name = typeof detail.name === "string" && detail.name ? detail.name : error instanceof Error ? "Error" : "NonError";
        message = typeof detail.message === "string" && detail.message ? detail.message : "(empty error message)";
        cardReason = detail.reason;
      }
    } catch { name = "UnreadableError"; message = "Error properties could not be read"; }
    if ((error instanceof CardNewsError || name === "CardNewsError" || message === "Card news: no_qualifying_topic") &&
      cardReason === "no_qualifying_topic")
      return { code: 0, value: { status: "no_action", reason: "no_qualifying_topic" } };
    const reason = error instanceof StoryError && error.reason === "invalid_topic" ? "invalid_arguments" :
      error instanceof StoryError || error instanceof TextStoryError || error instanceof ReviewCliError || error instanceof TrendsError || error instanceof CardNewsError || error instanceof NormalPostError || error instanceof PersonaConfigError ||
      error instanceof ReviewError || error instanceof ReciprocityStateError || error instanceof CardRequestError || error instanceof DealError ? error.reason :
      error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "operation_failed";
    if (sample && reason === "operation_failed") {
      const bounded = (text: string, limit: number) => text.replace(/https?:\/\/\S+/giu, "[url]")
        .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
        .replace(/((?:api[_-]?key|token|password|authorization)\s*[:=]\s*)\S+/giu, "$1[redacted]")
        .replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, limit);
      console.error(JSON.stringify({ event: "card_sample_error", name: bounded(name, 60), message: bounded(message, 200) }));
    }
    return { code: 1, value: { status: "error", reason } };
  }
}
export async function runReviewCli(args: readonly string[] = Bun.argv.slice(2)): Promise<number> {
  const result = await runReview(args);
  console.log(JSON.stringify(result.value));
  return result.code;
}
if (import.meta.main) process.exitCode = await runReviewCli();
