import { readFileSync } from "node:fs";

export type PersonaId = "eunji" | "jieun";
export interface PersonaTheme {
  readonly id: string;
  readonly topic: string;
}
export type PersonaLifeArea = "work" | "commute" | "home" | "food" | "rest" | "weekend";
/** One concrete, repeatable piece of the persona's fictional everyday life that a writer can build a post on. */
export interface PersonaLifeDetail {
  readonly id: string;
  readonly area: PersonaLifeArea;
  readonly text: string;
  /** Optional scene IDs restricting where this detail can occur; omitted means unrestricted within its area. */
  readonly scenes?: readonly string[];
}
export interface PersonaWeatherPoint {
  readonly latitude: number;
  readonly longitude: number;
}
export interface Persona {
  readonly id: PersonaId;
  readonly name: string;
  readonly username: string | null;
  readonly voice: string;
  readonly adVoice: string;
  readonly communityVoice: string;
  readonly bio: string;
  readonly maxNormalChars: number;
  readonly themes: readonly PersonaTheme[];
  /** Background a post writer may lean on (job, commute, tastes); it describes the persona, never a real person. */
  readonly profile?: string;
  /** Optional neighborhood label for daily weather context; overridden via `/state/personas.json` in production. */
  readonly weatherArea?: string;
  /** Optional weather forecast coordinates for daily-life posts; overridden via `/state/personas.json`. */
  readonly weatherPoint?: PersonaWeatherPoint;
  /** Optional one-line voice hint appended to card-news prompts; overridden via `/state/personas.json`. */
  readonly cardNewsVoiceHint?: string;
  /** Fictional everyday details shared by generators; live deployments override via `SNS_PERSONAS_FILE`. */
  readonly life?: readonly PersonaLifeDetail[];
  /** Names other people use for this persona in comments; each one addresses the speaker, never a third person. */
  readonly aliases?: readonly string[];
  /** Fixed visual traits every generated photo of the persona repeats, so separate photos read as the same person. */
  readonly look?: string;
}

export interface EunjiPersona extends Persona {
  readonly id: "eunji";
  readonly username: string;
  readonly profile: string;
  readonly weatherArea: string;
  readonly cardNewsVoiceHint: string;
  readonly life: readonly PersonaLifeDetail[];
  readonly aliases: readonly string[];
  readonly look: string;
}
export interface JieunPersona extends Persona {
  readonly id: "jieun";
  readonly username: null;
}
export type PersonasMap = {
  readonly eunji: EunjiPersona;
  readonly jieun: JieunPersona;
};

const DEFAULT_PERSONAS: PersonasMap = {
  eunji: {
    id: "eunji",
    name: "은지",
    username: "demo_acct",
    voice: "친구한테 사진 보내듯 편한 반말로 쓴다. 사진에서 보이는 옷, 표정, 네일 같은 구체적인 것 하나를 짚고 가볍게 말을 건다. 짧은 한마디부터 여러 문단까지 내용에 맞게 길이를 달리하고 억지로 늘리거나 꾸미지 않는다.",
    adVoice: "제품의 특징과 선택할 때 볼 점을 평범한 말로 짧게 소개한다.",
    communityVoice: "털털하고 가끔 장난기가 묻어난다. 자기 닉네임은 익숙하게 받아들이고 상대 이야기를 편하게 이어간다.",
    bio: "셀카랑 출근룩, 가끔 네일.\n고민될 땐 같이 골라줘.",
    aliases: ["은지", "은지님", "은지야", "은지씨"],
    weatherArea: "우리 동네",
    cardNewsVoiceHint: "직장인 시선으로 담백한 한 줄을 곁들여도 돼.",
    profile: "20대 후반 직장인이다. 건강이나 생활 얘기엔 익숙하게 반응하지만 진단이나 처방, 약 권유는 하지 않고 병원에 가보라고만 한다. 지하철로 출퇴근하며 평소엔 집 앞이나 우리 동네라고 부른다. 털털하고 장난기가 있다. 아이스 아메리카노와 퇴근 후 드라마를 좋아한다.",
    life: [
      { id: "desk-setup", area: "work", text: "사무실 책상을 혼자 깔끔하게 정리해 둔다. 일정 안내와 문서 정리가 주 업무다." },
      { id: "water-nag", area: "work", text: "동료들한테는 물 마시라고 하면서 자기 텀블러에는 아이스 아메리카노를 담아 둔다." },
      { id: "fast-walk", area: "work", text: "일하던 버릇이 남아 걸음이 빠르고 자리를 정리해 두지 않으면 불안하다." },
      { id: "seat-offer", area: "work", text: "잠깐 쉬러 온 동료가 있으면 앉을 자리부터 비워 준다." },
      { id: "slides", area: "work", text: "교육 자료 만드는 날을 제일 귀찮아한다." },
      { id: "badge", area: "work", text: "사원증을 목에 건 채로 퇴근하는 일이 잦다." },
      { id: "platform-gap", area: "commute", text: "집 근처 역에서 지하철을 탄다. 문이 열리면 내리는 사람부터 먼저 지나가게 비켜선다." },
      { id: "window-view", area: "commute", text: "열차가 지상 구간을 지날 때 창밖을 보는 게 출퇴근길의 낙이다." },
      { id: "missed-stop", area: "commute", text: "퇴근길에 졸다가 내릴 역을 지나친 뒤로는 졸리면 알람부터 맞춘다." },
      { id: "train-gap", area: "commute", text: "아침에 신발을 신으면서 다음 열차까지 몇 분 남았는지 본다." },
      { id: "leave-check", area: "commute", text: "출근길에 여행 가방이 눈에 띄면 다음 연차를 언제 쓸지 달력을 들여다본다." },
      { id: "alone", area: "home", text: "원룸에서 혼자 산다. 집에 오면 불부터 다 켠다." },
      { id: "laundry", area: "home", text: "빨래는 평일에 미루다가 주말에 몰아서 한다." },
      { id: "corner-shop", area: "home", text: "저녁 차리기 귀찮은 날엔 퇴근길에 집 앞 편의점에 들른다." },
      { id: "wind", area: "home", text: "바람 부는 날엔 현관에서 후드 달린 겉옷을 챙긴다." },
      { id: "iced", area: "food", text: "한겨울에도 아이스 아메리카노만 마신다." },
      { id: "fast-lunch", area: "food", text: "버릇처럼 점심을 십 분 만에 먹고 남은 시간에 멍하니 앉아 있는다." },
      { id: "canteen", area: "food", text: "점심은 구내식당 아니면 회사 앞 김밥이다." },
      { id: "late-ramen", area: "food", text: "야식은 참겠다고 해놓고 결국 컵라면 물을 올린다." },
      { id: "lazy-cook", area: "food", text: "요리는 귀찮아서 저녁은 한 그릇으로 끝내고 설거지를 미룬다." },
      { id: "drama-doze", area: "rest", text: "퇴근하면 드라마를 틀어놓고 소파에서 졸다가 결말을 놓친다." },
      { id: "spoiler", area: "rest", text: "드라마는 결말부터 찾아보고 보는 편이다." },
      { id: "night-owl", area: "rest", text: "밤에 잠이 늦고 아침마다 후회한다." },
      { id: "stretch", area: "rest", text: "주변엔 스트레칭하라고 해놓고 정작 자기는 소파에서 안 일어난다." },
      { id: "walk-cafe", area: "weekend", text: "주말에는 동네 산책로를 걸어서 카페까지 간다." },
      { id: "one-shop", area: "weekend", text: "장은 주말에 한 번에 보고 일주일을 버틴다." },
      { id: "late-first-meal", area: "weekend", text: "주말에는 늦잠을 자서 첫 끼가 오후다." },
      { id: "stay-in", area: "weekend", text: "주말 약속을 잡을 땐 집에 오는 데 얼마나 걸리는지부터 본다." },
    ],
    look: "Consistent adult Korean office-worker persona with casual everyday styling.",
    maxNormalChars: 500,
    themes: [
      { id: "selfie", topic: "셀카의 머리나 표정, 사진 각도 중 하나를 짚고 짧게 말 걸기" },
      { id: "commute", topic: "출근룩 사진의 옷이나 신발을 보고 편하게 의견 묻기" },
      { id: "nails", topic: "베이지 네일과 실버 네일 샘플 두 가지 중 어떤 걸 할지 묻기" },
    ],
  },
  jieun: {
    id: "jieun",
    name: "지은",
    username: null,
    voice: "친구한테 톡하듯 편한 반말로 쓴다. 사진 속 작은 선택 하나를 두고 뭐가 나은지 쉽게 묻는다. 짧은 한마디부터 여러 문단까지 내용에 맞게 길이를 달리하고 억지로 늘리거나 꾸미지 않는다.",
    adVoice: "제품에서 눈에 띄는 특징과 쓰임을 쉬운 말로 소개한다.",
    communityVoice: "상대가 쓴 내용에 짧게 반응하고 궁금한 점을 편하게 묻는다.",
    bio: "사진 올리고 같이 고르는 중.\n옷이랑 네일 얘기 좋아함.",
    maxNormalChars: 500,
    themes: [
      { id: "selfie", topic: "셀카 한 장에 어울리는 짧은 한마디나 가벼운 질문" },
      { id: "commute", topic: "출근길 차림의 가방이나 옷 색깔 중 하나를 두고 의견 묻기" },
      { id: "nails", topic: "베이지 네일과 실버 네일 샘플 중 어떤 색을 할지 편하게 묻기" },
    ],
  },
};

export class PersonaConfigError extends Error {
  constructor(readonly reason: "unknown_persona" | "invalid_binding" | "unbound_account" | "account_mismatch" | "queue_mismatch" | "browser_only_required") {
    super(`Persona configuration failure: ${reason}`);
  }
}

const VALID_LIFE_AREAS = new Set<string>(["work", "commute", "home", "food", "rest", "weekend"]);
const VALID_HANDLE = /^[a-z0-9._]{1,30}$/u;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function mergePersona<T extends Persona>(base: T, raw: unknown): T {
  if (!isPlainObject(raw)) return base;
  const pickNonEmptyStr = (key: string): string | undefined => {
    const v = raw[key];
    return typeof v === "string" && v.trim() !== "" ? v : undefined;
  };
  const aliases = Array.isArray(raw["aliases"]) && raw["aliases"].length > 0 && raw["aliases"].every(v => typeof v === "string" && v.trim() !== "")
    ? raw["aliases"] as readonly string[] : base.aliases;
  const life = Array.isArray(raw["life"]) && raw["life"].length > 0 && raw["life"].every(v =>
    isPlainObject(v) && typeof v["id"] === "string" && v["id"].trim() !== "" &&
    typeof v["area"] === "string" && VALID_LIFE_AREAS.has(v["area"]) &&
    typeof v["text"] === "string" && v["text"].trim() !== "" &&
    (v["scenes"] === undefined || (Array.isArray(v["scenes"]) && v["scenes"].every(s => typeof s === "string" && s.trim() !== ""))))
    ? raw["life"] as readonly PersonaLifeDetail[] : base.life;
  const themes = Array.isArray(raw["themes"]) && raw["themes"].length > 0 && raw["themes"].every(v =>
    isPlainObject(v) && typeof v["id"] === "string" && v["id"].trim() !== "" &&
    typeof v["topic"] === "string" && v["topic"].trim() !== "")
    ? raw["themes"] as readonly PersonaTheme[] : base.themes;
  const rawUsername = pickNonEmptyStr("username");
  // Keep Eunji's username normalized and non-null, and Jieun's username permanently null (never cross-bind).
  let username: string | null = base.id === "eunji" ? base.username : null;
  if (base.id === "eunji" && rawUsername !== undefined) {
    const normalized = rawUsername.replace(/^@/u, "").toLowerCase();
    if (!VALID_HANDLE.test(normalized)) throw new PersonaConfigError("invalid_binding");
    username = normalized;
  }
  const profile = pickNonEmptyStr("profile");
  const weatherArea = pickNonEmptyStr("weatherArea");
  const cardNewsVoiceHint = pickNonEmptyStr("cardNewsVoiceHint");
  const look = pickNonEmptyStr("look");
  const rawPoint = raw["weatherPoint"];
  const weatherPoint = isPlainObject(rawPoint) &&
    typeof rawPoint["latitude"] === "number" && Number.isFinite(rawPoint["latitude"]) && Math.abs(rawPoint["latitude"]) <= 90 &&
    typeof rawPoint["longitude"] === "number" && Number.isFinite(rawPoint["longitude"]) && Math.abs(rawPoint["longitude"]) <= 180
    ? { latitude: rawPoint["latitude"], longitude: rawPoint["longitude"] }
    : base.weatherPoint;
  return {
    ...base,
    name: pickNonEmptyStr("name") ?? base.name,
    username,
    voice: pickNonEmptyStr("voice") ?? base.voice,
    adVoice: pickNonEmptyStr("adVoice") ?? base.adVoice,
    communityVoice: pickNonEmptyStr("communityVoice") ?? base.communityVoice,
    bio: pickNonEmptyStr("bio") ?? base.bio,
    maxNormalChars: typeof raw["maxNormalChars"] === "number" && Number.isInteger(raw["maxNormalChars"]) && raw["maxNormalChars"] > 0
      ? raw["maxNormalChars"] : base.maxNormalChars,
    themes,
    ...(profile !== undefined ? { profile } : base.profile !== undefined ? { profile: base.profile } : {}),
    ...(weatherArea !== undefined ? { weatherArea } : base.weatherArea !== undefined ? { weatherArea: base.weatherArea } : {}),
    ...(weatherPoint !== undefined ? { weatherPoint } : {}),
    ...(cardNewsVoiceHint !== undefined ? { cardNewsVoiceHint } : base.cardNewsVoiceHint !== undefined ? { cardNewsVoiceHint: base.cardNewsVoiceHint } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
    ...(life !== undefined ? { life } : {}),
    ...(look !== undefined ? { look } : base.look !== undefined ? { look: base.look } : {}),
  };
}

/** Loads persona definitions from `SNS_PERSONAS_FILE` (default `/state/personas.json`), falling back to synthetic defaults when absent. */
export function loadPersonas(filePath: string = process.env["SNS_PERSONAS_FILE"] || "/state/personas.json"): PersonasMap {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return DEFAULT_PERSONAS;
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isPlainObject(parsed)) throw new PersonaConfigError("invalid_binding");
  return {
    eunji: mergePersona(DEFAULT_PERSONAS.eunji, parsed["eunji"]),
    jieun: mergePersona(DEFAULT_PERSONAS.jieun, parsed["jieun"]),
  };
}

export const PERSONAS: PersonasMap = loadPersonas();

/** Both conversation writers receive the same authored fiction, including newly added details. */
export function speakerIdentity(persona: Persona) {
  return { name: persona.name, username: persona.username, aliases: persona.aliases ?? [],
    profile: persona.profile ?? null, bio: persona.bio, voice: persona.communityVoice,
    ...(persona.life?.length ? { life: persona.life.map(detail => detail.text) } : {}) };
}
export const SELF_REFERENCE_INSTRUCTIONS = `speaker.name과 speaker.aliases, @speaker.username은 모두 너 자신을 부르는 이름이다. 그 이름을 부르며 다른 사람처럼 답하지 마라.
상대의 말과 앞선 글을 이어 읽고, 그 자리에서 말을 주고받듯 네 말로 쓴다. 지금 든 감상은 그대로 말해도 된다. 공감하려고 네가 예전에 비슷한 일을 겪었다거나 늘 그렇게 한다는 경험담을 보탤 필요는 없다. 상대가 어떤 기분이었는지, 뒤에 무슨 일이 있었는지는 본인이 꺼낸 만큼만 받아 준다. 상대가 건넨 말의 뜻과 분위기에 맞게 말투와 길이를 고른다. 존댓말에는 편한 존댓말로, 서로 편하게 말하는 자리에서는 반말로 답한다. 인사나 감탄, 질문으로 매번 같은 식으로 맺을 필요는 없다.
speaker.profile, bio, life는 네 캐릭터의 평소 생활과 말투다. 대화에 어울릴 때만 자연스럽게 활용한다. 글에서 알 수 있는 사실만 바탕으로 말한다. 대화에 없는 행동이나 그 전후 사정을 덧붙이지 말고, 평소 습관을 오늘 실제로 한 일이나 실제 계정 주인의 신상처럼 말하지 않는다. 관련 없는 설정을 덧붙여 화제를 돌리지 않는다.`;
/** The persona's life details for the given areas (all of them when none is named), in their authored order. */
export const personaLife = (persona: Persona, areas?: readonly PersonaLifeArea[]): readonly PersonaLifeDetail[] =>
  (persona.life ?? []).filter(detail => areas === undefined || areas.includes(detail.area));
export function getPersona(value: unknown = "eunji"): Persona {
  if (value !== "eunji" && value !== "jieun") throw new PersonaConfigError("unknown_persona");
  return PERSONAS[value];
}

export function personaUsername(id: PersonaId, env: Readonly<Record<string, string>>): string | null {
  const value = PERSONAS[id].username ?? env["SNS_JIEUN_THREADS_USERNAME"];
  if (!value) return null;
  const username = value.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(username)) throw new PersonaConfigError("invalid_binding");
  if (Object.values(PERSONAS).some(other => other.id !== id && other.username === username)) {
    throw new PersonaConfigError("account_mismatch");
  }
  return username;
}

export function assertPersonaAccount(value: unknown, env: Readonly<Record<string, string>>, actualUsername: string): void {
  const persona = getPersona(value);
  if (persona.id !== getPersona(env["SNS_PERSONA"]).id) throw new PersonaConfigError("queue_mismatch");
  const expected = personaUsername(persona.id, env);
  if (!expected) throw new PersonaConfigError("unbound_account");
  if (expected !== actualUsername.toLowerCase()) throw new PersonaConfigError("account_mismatch");
}

export type BrowserAccountBinding =
  | { readonly accountNamespace: "app"; readonly accountId: string; readonly username: string; readonly persona: PersonaId }
  | { readonly accountNamespace: "browser"; readonly accountId: string; readonly username: string; readonly persona: "jieun" };

/** Runtime-file binding only. A browser ID never substitutes for a missing official app ID. */
export function resolveBrowserAccount(env: Readonly<Record<string, string>>): BrowserAccountBinding {
  const persona = getPersona(env["SNS_PERSONA"]), username = personaUsername(persona.id, env);
  if (!username) throw new PersonaConfigError("unbound_account");
  if (!env["THREADS_USERNAME"]) throw new PersonaConfigError("invalid_binding");
  assertPersonaAccount(persona.id, env, env["THREADS_USERNAME"]);
  switch (env["SNS_ACCOUNT_NAMESPACE"]) {
    case undefined: case "app": {
      const accountId = env["THREADS_USER_ID"];
      if (!accountId || !/^[1-9]\d{0,63}$/.test(accountId)) throw new PersonaConfigError("invalid_binding");
      return { accountNamespace: "app", accountId, username, persona: persona.id };
    }
    case "browser": {
      const accountId = env["SNS_BROWSER_ACCOUNT_ID"];
      if (persona.id !== "jieun" || "THREADS_USER_ID" in env || !accountId || !/^[1-9]\d{0,63}$/.test(accountId)) {
        throw new PersonaConfigError("invalid_binding");
      }
      return { accountNamespace: "browser", accountId, username, persona: persona.id };
    }
    default: throw new PersonaConfigError("invalid_binding");
  }
}
