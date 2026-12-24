import { getPersona } from "../config/personas";
import type { PersonaId } from "../config/personas";
import { preparePhoto, renderPhoto } from "../integrations/image-gen";
import type { PhotoFailure, PhotoFailureReason, PhotoService, PhotoSpec, PrivatePhoto } from "../integrations/image-gen";
import { ReciprocityInvitationError, TipTopicsExhaustedError, writeFillerPost, writeReciprocityInvitation } from "../content/writer";
import type { PersonaContextReader } from "../content/persona-generation-context";

export type PrivateContentKind = "text" | "photo";
export type PrivateTextMode = "filler" | "invitation";

interface ContentSpec {
  readonly persona: PersonaId;
  readonly mode: PrivateTextMode;
  readonly previousMains: readonly string[];
  /** Filler only: pins the theme by excluding every other theme of the persona. */
  readonly themeId?: string;
  readonly photoContext?: string;
  readonly personaContext?: PersonaContextReader;
}
export interface TextContentRequest extends ContentSpec { readonly kind: "text" }
export interface PhotoContentRequest extends ContentSpec { readonly kind: "photo"; readonly photo: PhotoSpec }
export type PrivateContentRequest = TextContentRequest | PhotoContentRequest;

export interface PrivateContentDeps {
  readonly writeFiller: typeof writeFillerPost;
  readonly writeInvitation: typeof writeReciprocityInvitation;
  readonly photo?: PhotoService;
}

export interface PrivateText {
  readonly persona: PersonaId;
  readonly main: string;
  readonly topicTag: string;
  readonly theme: string;
}
export interface TextSuccess extends PrivateText { readonly status: "ok"; readonly kind: "text" }
export interface PhotoSuccess extends PrivateText {
  readonly status: "ok";
  readonly kind: "photo";
  readonly photo: PrivatePhoto;
}
export type TextFailureReason = "invalid_theme" | "missing_photo_service" | "persona_mismatch" | "themes_exhausted"
  | "invalid_invitation" | "duplicate_invitation" | "text_generation_failed";
export interface PrivateContentFailure {
  readonly status: "failed";
  readonly kind: PrivateContentKind;
  readonly stage: PhotoFailure["stage"] | "input" | "text";
  readonly reason: PhotoFailureReason | TextFailureReason;
  readonly httpStatus?: number;
}
export type PrivateContentResult = TextSuccess | PhotoSuccess | PrivateContentFailure;

type Fail = Omit<PrivateContentFailure, "kind">;
type Written = Awaited<ReturnType<typeof writeFillerPost>>;

const DEFAULT_DEPS: PrivateContentDeps = { writeFiller: writeFillerPost, writeInvitation: writeReciprocityInvitation };

function assertNever(value: never): never {
  throw new Error(`Unhandled variant: ${String(value)}`);
}

function excludedThemes(spec: ContentSpec): string[] | null {
  if (spec.themeId === undefined) return [];
  if (spec.mode === "invitation") return null;
  const themes = getPersona(spec.persona).themes;
  return themes.some(theme => theme.id === spec.themeId) ? themes.filter(theme => theme.id !== spec.themeId).map(theme => theme.id) : null;
}

function callWriter(spec: ContentSpec, excluded: string[], deps: PrivateContentDeps): Promise<Written> {
  switch (spec.mode) {
    case "filler": return deps.writeFiller([...spec.previousMains], excluded, { persona: spec.persona,
      ...(spec.personaContext === undefined ? {} : { personaContext: spec.personaContext }),
      ...(spec.photoContext === undefined ? {} : { photoContext: spec.photoContext }) });
    case "invitation": return deps.writeInvitation({ persona: spec.persona, previousMains: spec.previousMains,
      ...(spec.personaContext === undefined ? {} : { personaContext: spec.personaContext }) });
    default: return assertNever(spec.mode);
  }
}

async function generateText(
  spec: ContentSpec,
  excluded: string[],
  deps: PrivateContentDeps,
): Promise<{ readonly status: "ok"; readonly value: PrivateText } | Fail> {
  try {
    const written = await callWriter(spec, excluded, deps);
    if (written.persona !== spec.persona) return { status: "failed", stage: "text", reason: "persona_mismatch" };
    return { status: "ok", value: { persona: written.persona, main: written.main, topicTag: written.topicTag, theme: written.theme } };
  } catch (error) { // no-excuse-ok: catch (boundary: writer errors become redacted typed reasons)
    if (error instanceof TipTopicsExhaustedError) return { status: "failed", stage: "text", reason: "themes_exhausted" };
    if (error instanceof ReciprocityInvitationError) return { status: "failed", stage: "text", reason: error.reason };
    return { status: "failed", stage: "text", reason: "text_generation_failed" };
  }
}

/**
 * Private candidate generation. Never publishes, queues or uploads anything.
 * Order: theme check, then (photo only) config and reference verification, then text,
 * then at most one image request. A photo failure returns a failure, never text alone.
 */
export async function generatePrivateContent(
  request: PrivateContentRequest,
  deps: PrivateContentDeps = DEFAULT_DEPS,
): Promise<PrivateContentResult> {
  const excluded = excludedThemes(request);
  if (excluded === null) return { status: "failed", kind: request.kind, stage: "input", reason: "invalid_theme" };
  switch (request.kind) {
    case "text": {
      const text = await generateText(request, excluded, deps);
      if (text.status === "failed") return { ...text, kind: "text" };
      return { status: "ok", kind: "text", ...text.value };
    }
    case "photo": {
      const service = deps.photo;
      if (service === undefined) return { status: "failed", kind: "photo", stage: "config", reason: "missing_photo_service" };
      const prepared = await preparePhoto({ persona: request.persona, ...request.photo }, service);
      if (prepared.status === "failed") return { ...prepared, kind: "photo" };
      const text = await generateText({ ...request, photoContext: request.photo.scene }, excluded, deps);
      if (text.status === "failed") return { ...text, kind: "photo" };
      const photo = await renderPhoto(prepared.value, service);
      if (photo.status === "failed") return { ...photo, kind: "photo" };
      return { status: "ok", kind: "photo", ...text.value, photo: photo.value };
    }
    default: return assertNever(request);
  }
}
