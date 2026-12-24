import {
  assembleNoticeBlocks,
  clampSlackText,
  formatNoticeToSlackPayload,
  MAX_SLACK_BLOCKS,
  mrkdwnSectionBlocks,
  parseNoticeEnvelope,
  plainToSlackMrkdwn,
  type SlackBlock,
  type SlackFormattedPayload,
  type SlackTextObject,
} from "../integrations/notify/slack-format";

const ACTIVITY_TOPIC_EMOJI: Readonly<Record<string, string>> = {
  스하리: "💬",
  반하리: "↩️",
  팔로우기록: "👥",
  좋아요기록: "❤️",
  게시기록: "📣",
};

function decorateActivityTopicSection(mrkdwn: string): string {
  return mrkdwn.replace(/^\*(스하리|반하리|팔로우기록|좋아요기록|게시기록)(?=\s|\*|$)/, (full, topic: string) => {
    const icon = ACTIVITY_TOPIC_EMOJI[topic];
    return icon === undefined ? full : `${icon} ${full}`;
  });
}

export function formatKoreanCounts(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9_#./:])(\d{4,})(?=명|건|회|원)/g, digits => Number(digits).toLocaleString("en-US"))
    .replace(/(최근 7일|하루 평균|대비)\s+([+-]?)(\d{4,})(?![\d-])/g, (_full, prefix: string, sign: string, digits: string) =>
      `${prefix} ${sign}${Number(digits).toLocaleString("en-US")}`);
}

function boldColonLine(mrkdwnLine: string): string {
  const clean = mrkdwnLine.trim().replace(/^•\s+/, "");
  const colonIdx = clean.indexOf(": ");
  if (colonIdx > 0 && colonIdx <= 48 && !clean.slice(0, colonIdx).includes("*")) {
    return `• *${clean.slice(0, colonIdx)}*: ${clean.slice(colonIdx + 2)}`;
  }
  return `• ${clean}`;
}

function formatHeadlineTrialParagraph(paragraphMrkdwn: string): string {
  const lines = paragraphMrkdwn.split("\n").map(line => line.trim()).filter(Boolean);
  if (lines.length === 0) return paragraphMrkdwn;
  const first = lines[0]!;
  const parenMatch = /^특가 첫 줄 실험\s*\((.+)\)$/.exec(first);
  const out: string[] = [
    parenMatch ? `🧪 *특가 첫 줄 실험*\n_${parenMatch[1]!}_` : `🧪 *${first}*`,
  ];
  for (const line of lines.slice(1)) {
    const arm = /^([AB]\s+[^·]+?)\s*·\s*(.+)$/.exec(line);
    if (arm) {
      const rest = arm[2]!;
      const splitIdx = rest.indexOf(" · 대표 링크 클릭 ");
      if (splitIdx > 0) {
        out.push(`• *${arm[1]!.trim()}* · ${rest.slice(0, splitIdx).trim()}`);
        out.push(`  └ ${rest.slice(splitIdx + 3).trim()}`);
        continue;
      }
      const viewsIdx = rest.indexOf(" · 조회 ");
      if (viewsIdx > 0) {
        out.push(`• *${arm[1]!.trim()}* · ${rest.slice(0, viewsIdx).trim()}`);
        out.push(`  └ ${rest.slice(viewsIdx + 3).trim()}`);
        continue;
      }
      out.push(`• *${arm[1]!.trim()}* · ${rest}`);
      continue;
    }
    out.push(boldColonLine(line));
  }
  return out.join("\n");
}

function buildPerformanceBlocks(input: {
  readonly headerBlock: SlackBlock;
  readonly summaryPlain: string;
  readonly summaryMrkdwn: string;
  readonly bodyParts: readonly string[];
  readonly fieldBlocks: readonly SlackBlock[];
  readonly nextBlocks: readonly SlackBlock[];
  readonly markupBlocks: readonly SlackBlock[];
  readonly footerBlock: SlackBlock;
  readonly toMrkdwn: (raw: string) => string;
}): readonly SlackBlock[] {
  const fmt = (raw: string) => formatKoreanCounts(raw);
  const formattedSummaryPlain = fmt(input.summaryPlain);
  const followerMatch = /^팔로워\s+([\d,]+명)\s*\((.+)\)$/.exec(formattedSummaryPlain);
  const followerField: SlackTextObject | undefined = followerMatch
    ? {
      type: "mrkdwn",
      text: `*팔로워*\n*${plainToSlackMrkdwn(followerMatch[1]!)}* (${plainToSlackMrkdwn(followerMatch[2]!)})`,
    }
    : undefined;
  let weekGrowthField: SlackTextObject | undefined;
  let engageField: SlackTextObject | undefined;
  let yesterdayPartnersField: SlackTextObject | undefined;
  let followBackField: SlackTextObject | undefined;
  let monthPartnersField: SlackTextObject | undefined;

  const contentBlocks: SlackBlock[] = [];
  for (const rawPart of input.bodyParts) {
    const partLines = fmt(rawPart).split("\n").map(line => line.trim()).filter(Boolean);
    if (partLines.length === 0) continue;
    const isReciprocityPart = partLines[0]!.startsWith("스하리 · 반하리 성과");
    const isPartnersPart = partLines[0]!.startsWith("쿠팡 파트너스") || partLines[0]!.startsWith("특가 채널");
    const isTrialPart = partLines[0]!.startsWith("특가 첫 줄 실험");
    const isPatternPart = partLines[0]!.startsWith("글 끝맺음") || partLines[0]!.startsWith("카드 분야");
    const isChannelTrendPart = partLines[0]!.startsWith("계정 최근 7일:") ||
      partLines[0]!.startsWith("일별 팔로워 증감") ||
      partLines[0]!.startsWith("팔로워 증감(") ||
      partLines[0]!.startsWith("최근 7일 게시물 유형별");
    const isGrowthPart = !isReciprocityPart && !isPartnersPart && !isTrialPart && !isPatternPart && !isChannelTrendPart && partLines.some(line =>
      line.startsWith("최근 7일 ") || line.startsWith("교류 (") || line.startsWith("미해결 교류") ||
      line.startsWith("측정:") || line.startsWith("마지막 측정:") || line.startsWith("측정 공백"));

    if (isGrowthPart) {
      const remaining: string[] = [];
      for (const line of partLines) {
        const weekMatch = weekGrowthField === undefined ? /^최근 7일\s+([+-]?[\d,]+)\s*·\s*하루 평균\s+(.+)$/.exec(line) : null;
        if (weekMatch) {
          weekGrowthField = {
            type: "mrkdwn",
            text: `*최근 7일*\n*${plainToSlackMrkdwn(weekMatch[1]!)}* (일평균 ${plainToSlackMrkdwn(weekMatch[2]!)})`,
          };
          continue;
        }
        const engageMatch = engageField === undefined ? /^교류\s+\(([^)]+)\)\s*·\s*(.+)$/.exec(line) : null;
        if (engageMatch) {
          engageField = {
            type: "mrkdwn",
            text: `*교류 (${plainToSlackMrkdwn(engageMatch[1]!)})*\n${plainToSlackMrkdwn(engageMatch[2]!.replace("스하리 묶음 ", "스하리 "))}`,
          };
          continue;
        }
        remaining.push(boldColonLine(input.toMrkdwn(line)));
      }
      if (remaining.length > 0) {
        contentBlocks.push(...mrkdwnSectionBlocks(`📈 *성장 · 측정 상세*\n${remaining.join("\n")}`));
      }
      continue;
    }

    if (isReciprocityPart) {
      const first = partLines[0]!;
      const parenMatch = /^스하리 · 반하리 성과\s*\((.+)\)$/.exec(first);
      const headerLine = parenMatch
        ? `🤝 *스하리 · 반하리 성과*\n_${plainToSlackMrkdwn(parenMatch[1]!)}_`
        : `🤝 *${input.toMrkdwn(first)}*`;
      const remaining: string[] = [];
      for (const line of partLines.slice(1)) {
        const followBackMatch = followBackField === undefined
          ? /^신규 스하리 맞팔\(([^)]+)\):\s*(.+)$/.exec(line)
          : null;
        if (followBackMatch && !followBackMatch[2]!.startsWith("확인 불가")) {
          followBackField = {
            type: "mrkdwn",
            text: `*신규 스하리 맞팔 (${plainToSlackMrkdwn(followBackMatch[1]!)})*\n${plainToSlackMrkdwn(followBackMatch[2]!)}`,
          };
          continue;
        }
        remaining.push(boldColonLine(input.toMrkdwn(line)));
      }
      contentBlocks.push(...mrkdwnSectionBlocks(remaining.length > 0 ? `${headerLine}\n${remaining.join("\n")}` : headerLine));
      continue;
    }

    if (isPartnersPart) {
      const remaining: string[] = [];
      for (const line of partLines) {
        const yesterdayMatch = yesterdayPartnersField === undefined
          ? /^쿠팡 파트너스 어제\(([^)]+)\):\s*(.+)$/.exec(line)
          : null;
        if (yesterdayMatch) {
          yesterdayPartnersField = {
            type: "mrkdwn",
            text: `*어제 파트너스 (${plainToSlackMrkdwn(yesterdayMatch[1]!)})*\n${plainToSlackMrkdwn(yesterdayMatch[2]!)}`,
          };
          continue;
        }
        const monthMatch = monthPartnersField === undefined
          ? /^이번 달 누적\(([^)]+)\):\s*(.+)$/.exec(line)
          : null;
        if (monthMatch) {
          monthPartnersField = {
            type: "mrkdwn",
            text: `*이번 달 파트너스 (${plainToSlackMrkdwn(monthMatch[1]!)})*\n${plainToSlackMrkdwn(monthMatch[2]!)}`,
          };
          continue;
        }
        remaining.push(boldColonLine(input.toMrkdwn(line)));
      }
      if (remaining.length > 0) {
        contentBlocks.push(...mrkdwnSectionBlocks(`🛒 *쿠팡 파트너스 · 특가*\n${remaining.join("\n")}`));
      }
      continue;
    }

    if (isTrialPart) {
      contentBlocks.push(...mrkdwnSectionBlocks(formatHeadlineTrialParagraph(input.toMrkdwn(partLines.join("\n")))));
      continue;
    }

    if (isPatternPart) {
      const patternLines = partLines.map(line => boldColonLine(input.toMrkdwn(line)));
      contentBlocks.push(...mrkdwnSectionBlocks(`✍️ *콘텐츠 패턴 (최근 7일)*\n${patternLines.join("\n")}`));
      continue;
    }

    if (isChannelTrendPart) {
      const trendLines = partLines.map(line => boldColonLine(input.toMrkdwn(line)));
      contentBlocks.push(...mrkdwnSectionBlocks(`📌 *채널 추이 · 콘텐츠 성과*\n${trendLines.join("\n")}`));
      continue;
    }

    contentBlocks.push(...mrkdwnSectionBlocks(input.toMrkdwn(partLines.join("\n"))));
  }

  const kpiFields = [
    followerField,
    weekGrowthField,
    engageField,
    yesterdayPartnersField,
    followBackField,
    monthPartnersField,
  ].filter((field): field is SlackTextObject => field !== undefined);

  const topBlocks: SlackBlock[] = [input.headerBlock];
  if (followerField === undefined && input.summaryMrkdwn !== "") {
    topBlocks.push({
      type: "section",
      text: { type: "mrkdwn", text: clampSlackText(`*${formatKoreanCounts(input.summaryMrkdwn).replace(/\s+/g, " ").trim()}*`, 2900) },
    });
  }
  if (kpiFields.length > 0) {
    topBlocks.push({ type: "section", fields: kpiFields.slice(0, 10) });
  }

  const bodyWithDividers: SlackBlock[] = [];
  for (const block of contentBlocks) {
    if (bodyWithDividers.length > 0 || topBlocks.length > 1) {
      bodyWithDividers.push({ type: "divider" });
    }
    bodyWithDividers.push(block);
  }

  const tail = [...input.fieldBlocks, ...input.nextBlocks, ...input.markupBlocks, input.footerBlock];
  const needsTailDivider = bodyWithDividers.length > 0 && (input.fieldBlocks.length > 0 || input.markupBlocks.length > 0);
  const maxContent = Math.max(0, MAX_SLACK_BLOCKS - topBlocks.length - (needsTailDivider ? 1 : 0) - tail.length);
  const trimmedBody = bodyWithDividers.slice(0, maxContent);
  return [
    ...topBlocks,
    ...trimmedBody,
    ...(trimmedBody.length > 0 && (input.fieldBlocks.length > 0 || input.markupBlocks.length > 0) ? [{ type: "divider" as const }] : []),
    ...tail,
  ].slice(0, MAX_SLACK_BLOCKS);
}

/** Reporting-owned Slack Block Kit formatter for daily `[성과]` performance reports. */
export function formatPerformanceSlackPayload(text: string): SlackFormattedPayload {
  const envelope = parseNoticeEnvelope({ text, html: false });
  if (envelope === null || envelope.kind !== "성과" || envelope.bodyParts.length === 0) {
    return formatNoticeToSlackPayload({ text, html: false });
  }
  const displaySummaryPlain = formatKoreanCounts(envelope.summaryPlain);
  const fallbackText = clampSlackText(
    displaySummaryPlain !== ""
      ? `${envelope.emoji} [${envelope.kind}] ${displaySummaryPlain}${envelope.statusPlain ? ` · ${envelope.statusPlain}` : ""}`
      : `${envelope.emoji} [${envelope.kind}] ${envelope.title}${envelope.statusPlain ? ` · ${envelope.statusPlain}` : ""}`,
    240,
  );
  return {
    fallbackText,
    blocks: buildPerformanceBlocks({
      headerBlock: envelope.headerBlock,
      summaryPlain: envelope.summaryPlain,
      summaryMrkdwn: envelope.summaryMrkdwn,
      bodyParts: envelope.bodyParts,
      fieldBlocks: envelope.fieldBlocks,
      nextBlocks: envelope.nextBlocks,
      markupBlocks: envelope.markupBlocks,
      footerBlock: envelope.footerBlock,
      toMrkdwn: envelope.toMrkdwn,
    }),
  };
}

/** Reporting-owned Slack Block Kit formatter for multi-topic `[교류]` activity digests. */
export function formatActivityDigestSlackPayload(text: string, html = true): SlackFormattedPayload {
  const envelope = parseNoticeEnvelope({ text, html });
  if (envelope === null || envelope.kind !== "교류" || envelope.bodyParts.length === 0) {
    return formatNoticeToSlackPayload({ text, html });
  }
  const bodyBlocks = envelope.bodyParts.flatMap(part => mrkdwnSectionBlocks(decorateActivityTopicSection(envelope.toMrkdwn(part))));
  return { fallbackText: envelope.fallbackText, blocks: assembleNoticeBlocks(envelope, bodyBlocks) };
}
