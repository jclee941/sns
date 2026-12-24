import { kstDay } from "../config/kst";

export const TEXT_STORY_THEME = "text-story";
export const TEXT_STORY_PUBLISH_HOUR = 22;

type Settings = Readonly<Record<string, string | undefined>>;
export function storyGrant(key: "SNS_TEXT_STORY" | "SNS_TEXT_STORY_AUTO_PUBLISH", file: Settings, ambient: Settings): boolean {
  return file[key] === "true" && (ambient[key] === undefined || ambient[key] === "true");
}

export const storyRequestId = (now: number): string => `story-auto-${kstDay(now)}`;
export const storyRequest = (id: string | undefined, now: number): boolean =>
  id === storyRequestId(now);
