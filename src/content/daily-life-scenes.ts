import { PERSONAS, personaLife, type PersonaLifeArea, type PersonaLifeDetail } from "../config/personas";
import { KST_OFFSET_MS } from "../config/kst";
import { DAILY_LIFE_THEME } from "./card-news-policy";
import type { NormalDraft } from "./normal-posts";

export interface DailyLifeScene {
  readonly id: string;
  /** Which KST days the scene can truthfully happen on, so a 22:00 post never shows a weekday office on a Sunday. */
  readonly days: "weekday" | "weekend";
  /** What the photo shows, in Korean; the caption writer receives exactly this. */
  readonly description: string;
  /** Which parts of the persona's life this moment can truthfully carry; the day's detail is picked from them. */
  readonly areas: readonly [PersonaLifeArea, ...PersonaLifeArea[]];
  readonly prompt: string;
}
const EUNJI = PERSONAS.eunji;
/** The configured persona profile is the only source of who she is; scenes are generic slots and the model derives the details from it. */
const PERSONA_DAY = `This is the ordinary day of ${EUNJI.name}, a fictional Korean woman. Her background, the only source for where she lives, how she commutes, what her job and tastes are, for choosing plausible details only and never written anywhere in the picture: ${EUNJI.profile} Do not add any life detail the background does not support. The scene itself is the subject of the photo: the place, objects, light and view. Her body is never the subject: no body-part close-up, and nothing of her centered in the frame. A hand or arm may appear only incidentally, and a knee or part of a leg only partially at the edge of the frame in a natural resting pose (for example a knee at the desk edge or legs half in frame on a train seat), never centered, never a close-up, never crossed-leg or thigh framing. Only when such a body part happens to be visible, keep it consistent with her established appearance: ${EUNJI.look} No face, head, selfie, mirror or identifiable reflection; nobody else is in the frame.`;
const SCENE_LOOK = "A natural, candid phone snapshot she took herself in passing, ordinary available light, slightly off-center framing and small signs of use; nothing staged like a stock photo, no filter or heavy retouching, no visible face and no readable text, logos or anyone's personal records anywhere.";
const scene = (id: string, days: DailyLifeScene["days"], areas: DailyLifeScene["areas"], description: string,
  shot: string): DailyLifeScene => ({ id, days, description, areas, prompt: `${shot} ${PERSONA_DAY} ${SCENE_LOOK}` });
export const DAILY_LIFE_SCENES: readonly [DailyLifeScene, ...DailyLifeScene[]] = [
  scene("morning", "weekday", ["commute", "home"], "출근 전 집 근처 아침 풍경",
    "Early morning just before work, her own point of view of the surroundings of the place where she lives according to her background, soft morning light; her hand at the edge of the frame at most."),
  scene("commute", "weekday", ["commute"], "출근길 이동 중 창밖과 손에 든 마실 것",
    "Her own point of view during the morning commute, travelling the way her background says she does: one hand holding a plain drink she likes with no logo, and the view outside the window in motion blur."),
  scene("work", "weekday", ["work"], "일하는 자리 책상 위 소품",
    "Looking down at her own desk at work as her job in her background implies, mid-morning: a few small work objects, a mug or tumbler and part of a keyboard; no screens with readable content."),
  scene("lunch", "weekday", ["food", "work"], "점심시간에 먹는 점심과 마실 것",
    "A quick phone photo of her weekday lunch break: a simple lunch and a drink she likes beside it on a table, nothing printed or branded in view."),
  scene("after-work", "weekday", ["rest"], "퇴근하고 집에서 쉬는 저녁",
    "Her own point of view at home in the evening after work, relaxing the way her background says she likes to: a cushion, a drink in her hand and a glowing screen out of focus with nothing readable."),
  scene("evening-commute", "weekday", ["commute"], "퇴근길 이동 중 창밖 저녁 풍경",
    "Her own point of view on the way home after work, travelling the way her background says she does: the evening view outside the window, dusk or city lights in motion blur."),
  scene("evening-shop", "weekday", ["home", "food"], "퇴근길에 들른 가게에서 고른 저녁거리",
    "A quick phone photo after work of the few things she picked up for dinner in a small shop near home: a basket or a bag with plain unbranded food items, nothing printed in view."),
  scene("dinner", "weekday", ["food", "home"], "집에서 차린 간단한 저녁 한 끼",
    "Looking down at a simple weeknight dinner for one on her table at home: one or two plain dishes and a drink she likes, slightly messy, nothing printed or branded in view."),
  scene("weekend-cafe", "weekend", ["weekend", "food"], "주말 동네 카페 창가에서 마시는 커피",
    "Her own point of view at a window seat of a small neighbourhood cafe on a weekend where she lives according to her background: a drink she likes on the table and the street outside, no logo or menu text in view."),
  scene("weekend-brunch", "weekend", ["weekend", "food"], "주말에 늦잠 자고 집에서 먹는 첫 끼",
    "Her first meal at home after sleeping in on the weekend: a simple unhurried meal on the table in natural daylight, a mug beside it; nothing printed in view."),
  scene("weekend-night", "weekend", ["rest"], "주말 밤 집에서 드라마 보는 자리",
    "Her own point of view on a weekend night at home, relaxing the way her background says she likes to: a blanket, a snack bowl and a glowing screen out of focus with nothing readable."),
  scene("weekend-errand", "weekend", ["weekend", "home"], "주말 동네에서 장 보거나 산책하는 길",
    "Her own point of view on a weekend errand or stroll in the neighbourhood where she lives according to her background: ordinary shop or street details, nothing printed or branded in view."),
  scene("weekend-home", "weekend", ["home", "weekend"], "주말 오후 집에서 빨래나 집안일 하는 순간",
    "A weekend afternoon at home: an everyday household chore in progress such as folded laundry next to a mug, warm window light; nothing printed in view."),
];
/** KST weekday decides the pool; rotation by authored count keeps consecutive posts varied. */
export function pickDailyLifeScene(now: number, authored: number): DailyLifeScene {
  const day = new Date(now + KST_OFFSET_MS).getUTCDay(), kind = day === 0 || day === 6 ? "weekend" : "weekday";
  const pool = DAILY_LIFE_SCENES.filter(item => item.days === kind);
  return pool[authored % pool.length] ?? DAILY_LIFE_SCENES[0];
}

/** Time-specific habits can only be today's event in a scene at the corresponding time and place. */
const detailScenes: Readonly<Partial<Record<string, readonly string[]>>> = {
  "canteen": ["lunch"], "fast-lunch": ["lunch"], "late-ramen": ["dinner"], "lazy-cook": ["dinner"],
  "late-first-meal": ["weekend-brunch", "weekend-home"], "corner-shop": ["evening-shop"],
  "missed-stop": ["evening-commute"], "train-gap": ["morning", "commute"], "leave-check": ["morning", "commute"],
  "platform-gap": ["commute", "evening-commute"], "walk-cafe": ["weekend-errand", "weekend-cafe"],
  "one-shop": ["weekend-errand"], "laundry": ["weekend-home"], "badge": ["work"],
  "window-view": ["commute", "evening-commute"], "wind": ["morning", "weekend-errand", "evening-shop"],
  "seat-offer": ["work"], "slides": ["work"], "desk-setup": ["work"],
};

const dayNumber = (now: number): number => Math.floor((now + KST_OFFSET_MS) / 86_400_000);
export function pickDailyLifeDetail(item: DailyLifeScene, now: number, history: readonly NormalDraft[] = []): PersonaLifeDetail | null {
  const rejected = new Set<string>();
  for (const draft of history) {
    if (draft.normalTheme !== DAILY_LIFE_THEME || (draft.persona ?? "eunji") !== "eunji" ||
      draft.ownerReview?.rejection === undefined || dayNumber(Date.parse(draft.createdAt)) !== dayNumber(now)) continue;
    if (draft.dailyLifeDetailId !== undefined) {
      rejected.add(draft.dailyLifeDetailId);
      continue;
    }
    // Older candidates stored only the scene. Reconstruct their original, unfiltered day-of-writing rotation.
    const previous = DAILY_LIFE_SCENES.find(scene => scene.id === draft.inviteScene);
    if (previous !== undefined) {
      const legacy = personaLife(EUNJI, previous.areas);
      const detail = legacy[dayNumber(Date.parse(draft.createdAt)) % legacy.length];
      if (detail !== undefined) rejected.add(detail.id);
    }
  }
  const pool = personaLife(EUNJI, item.areas).filter(({ id, scenes }) =>
    ((scenes ?? detailScenes[id])?.includes(item.id) ?? true) && !rejected.has(id));
  return pool[dayNumber(now) % pool.length] ?? null;
}

/** Owner 2026-11-30 ("일상글 너무똑같아"): six posts in a row were one line restating the scene and ending "다들 ...?".
 *  The angle decides what she says about the moment and how long; only one of them asks the reader anything. */
export interface DailyLifeAngle { readonly id: string; readonly ask: boolean; readonly lines: 1 | 3; readonly instruction: string }
export const DAILY_LIFE_ANGLES: readonly [DailyLifeAngle, ...DailyLifeAngle[]] = [
  { id: "gripe", ask: false, lines: 1, instruction: "그 순간 사소하게 귀찮았거나 지쳤던 것 하나를 혼잣말처럼 툭 던진다." },
  { id: "small-joy", ask: false, lines: 3, instruction: "그 순간 사소하게 기분 좋았던 것 하나를 담백하게 말한다." },
  { id: "ask", ask: true, lines: 1, instruction: "그 순간 궁금해진 것 하나를 읽는 사람에게 가볍게 묻는다." },
  { id: "food", ask: false, lines: 3, instruction: "그때 먹거나 마신 것 또는 먹고 싶었던 것에 대해 솔직한 한마디를 한다." },
  { id: "slip", ask: false, lines: 3, instruction: "그 순간 자기가 한 허술한 행동이나 딴생각 하나를 장난스럽게 털어놓는다." },
  { id: "tomorrow", ask: false, lines: 1, instruction: "그 순간 떠오른 내일이나 남은 한 주에 대한 걱정이나 기대 하나를 말한다." },
];
/** One angle per KST day, so consecutive posts never share one. */
export function pickDailyLifeAngle(now: number): DailyLifeAngle {
  return DAILY_LIFE_ANGLES[Math.floor((now + KST_OFFSET_MS) / 86_400_000) % DAILY_LIFE_ANGLES.length] ?? DAILY_LIFE_ANGLES[0];
}
