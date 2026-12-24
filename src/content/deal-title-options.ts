const normalize = (title: string) => title.normalize("NFKC").toLowerCase();
const UNIT_ALIASES: ReadonlyMap<string, string> = new Map([
  ["퍼센트", "%"], ["밀리리터", "ml"], ["리터", "l"], ["킬로그램", "kg"], ["그램", "g"],
]);
const packTokens = (title: string) => Array.from(normalize(title).matchAll(
  /(?<![\d.])(\d+(?:,\d{3})*(?:\.\d+)?)\s*(개입|매입|퍼센트|밀리리터|리터|킬로그램|그램|kg|mg|ml|cl|dl|mm|cm|g|l|m|개|캔|팩|봉|병|세트|포|매|롤|장|정|입|p|구|%)(?![a-z\d])/gu),
([, amount = "", rawUnit = ""]) => {
  const unit = UNIT_ALIASES.get(rawUnit) ?? rawUnit;
  return { value: `${amount.replaceAll(",", "")}${unit}`, unit };
});
const COUNT_UNITS: ReadonlySet<string> = new Set([
  "개", "개입", "캔", "팩", "봉", "병", "세트", "포", "매", "매입", "롤", "장", "정", "입", "p", "구",
]);
const INNER_PIECE_UNITS: ReadonlySet<string> = new Set(["p", "입", "개입"]);
const MEASURE_UNITS: ReadonlySet<string> = new Set([
  "g", "kg", "mg", "ml", "l", "cl", "dl", "mm", "cm", "m",
]);
const byUnit = (packs: ReturnType<typeof packTokens>, unit: string) =>
  packs.filter(pack => pack.unit === unit).map(pack => pack.value).sort();
const innerNumbers = (packs: ReturnType<typeof packTokens>) =>
  packs.filter(pack => INNER_PIECE_UNITS.has(pack.unit)).map(pack => pack.value.slice(0, -pack.unit.length)).sort();
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, i) => value === b[i]);
export const hasQuantityPackToken = (title: string): boolean => packTokens(title).some(pack => pack.unit !== "%");
export const hasCountPackToken = (title: string): boolean => packTokens(title).some(pack => COUNT_UNITS.has(pack.unit));

/** A post's explicit quantities must be present on the exact option, not just on a similarly named search row. An option
 * name that states no quantity at all (a percentage such as "국산 100%" is none) neither confirms nor contradicts them
 * (about half of Coupang's search rows, 2026-12-10: "립톤 아이스티 믹스 복숭아맛"): it is compatible but never complete,
 * so the caller's posted-price rule must single the option out. A stated different quantity is a conflict, and so is a
 * different percentage both name: "카카오 70%" is not an "85%" row (2026-12-10 review round 4). */
export function dealOptionMatch(title: string, optionName: string): { compatible: boolean; complete: boolean } {
  const expected = packTokens(title), actual = packTokens(optionName);
  const postedShares = byUnit(expected, "%"), rowShares = byUnit(actual, "%");
  if (postedShares.length > 0 && rowShares.length > 0 && !same(postedShares, rowShares)) {
    return { compatible: false, complete: false };
  }
  const compatible = actual.every(pack => pack.unit === "%")
    ? true
    : expected.every(({ unit }) => {
      if (unit === "%") return true;
      const requested = byUnit(expected, unit), offered = byUnit(actual, unit);
      if (same(requested, offered)) return true;
      if (INNER_PIECE_UNITS.has(unit)) {
        const expectedInner = innerNumbers(expected), actualInner = innerNumbers(actual);
        if (actualInner.length > 0) return same(expectedInner, actualInner);
        if (expected.some(pack => COUNT_UNITS.has(pack.unit) && !INNER_PIECE_UNITS.has(pack.unit)) ||
          !actual.some(pack => COUNT_UNITS.has(pack.unit))) return true;
        const actualEach = byUnit(actual, "개");
        const sharedMeasure = expected.some(pack => MEASURE_UNITS.has(pack.unit)) &&
          actual.some(pack => MEASURE_UNITS.has(pack.unit));
        return actualEach.length > 0 && ((sharedMeasure && same(actualEach, ["1개"])) ||
          same(expectedInner, actualEach.map(value => value.slice(0, -1))));
      }
      // A single 120개입/120입/120p pack can be advertised as 120개, but two such packs cannot.
      if (unit === "개" && !expected.some(pack => INNER_PIECE_UNITS.has(pack.unit)) &&
        (offered.length === 0 || same(offered, ["1개"]))) {
        const actualInner = innerNumbers(actual);
        if (actualInner.length > 0 && same(requested.map(value => value.slice(0, -1)), actualInner)) return true;
      }
      if (unit === "매" && !expected.some(pack => pack.unit === "매입") &&
        (offered.length === 0 || same(offered, ["1매"])) &&
        same(requested.map(value => `${value}입`), byUnit(actual, "매입"))) return true;
      // Coupang rows often list canned packs as `개` while community posts say `캔` (and vice versa).
      if (unit === "캔" && !actual.some(pack => pack.unit === "캔") &&
        same(requested.map(value => value.replace(/캔$/u, "개")), byUnit(actual, "개"))) return true;
      if (unit === "개" && !actual.some(pack => pack.unit === "개") &&
        same(requested.map(value => value.replace(/개$/u, "캔")), byUnit(actual, "캔"))) return true;
      // Partial Coupang rows often omit either the pack count ("사리곰탕면 111g") or the measure ("콜라 24개") without contradicting it;
      // `complete` remains false so the caller's single-price rule (`singledOut`) verifies the exact option.
      if (COUNT_UNITS.has(unit) && offered.length === 0 && !actual.some(pack => COUNT_UNITS.has(pack.unit))) return true;
      if (MEASURE_UNITS.has(unit) && offered.length === 0 && !actual.some(pack => MEASURE_UNITS.has(pack.unit))) return true;
      return false;
    });
  return { compatible, complete: compatible && expected.some(pack => pack.unit !== "%") &&
    same(expected.map(pack => pack.value).sort(), actual.map(pack => pack.value).sort()) };
}

/** A narrowly scoped fallback for titles like 버블업 캡슐세제 120개: added words or compound infixes, not substitutions. */
export function dealExpandedTitleMatch(title: string, productName: string): boolean {
  if (!packTokens(title).some(pack => pack.unit !== "%")) return false;
  const firstWord = (name: string) => normalize(name).match(/[\p{L}\p{N}]+/u)?.[0];
  if (firstWord(title) !== firstWord(productName)) return false;
  const compact = (name: string) => normalize(name).replace(/(\d)\s*(개|매)입/gu, "$1$2").replace(/[^\p{L}\p{N}]/gu, "");
  const post = [...compact(title)], row = compact(productName);
  if (post.length < 7) return false;
  let position = -1;
  for (const char of post) {
    position = row.indexOf(char, position + 1);
    if (position === -1) return false;
  }
  const pairs = post.slice(1).map((char, index) => `${post[index]}${char}`);
  return pairs.filter(pair => row.includes(pair)).length / pairs.length >= 0.85;
}
