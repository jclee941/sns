export const KST_OFFSET_MS = 9 * 3_600_000;

/** KST calendar day as YYYY-MM-DD. */
export const kstDay = (ms: number): string => new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);

/** KST time as "MM/DD HH:mm"; the caller guards non-finite input. */
export const kstStamp = (ms: number): string => new Date(ms + KST_OFFSET_MS).toISOString().slice(5, 16).replace("-", "/").replace("T", " ");

/** KST calendar-day index since the epoch. */
export const kstDayIndex = (ms: number): number => Math.floor((ms + KST_OFFSET_MS) / 86_400_000);
