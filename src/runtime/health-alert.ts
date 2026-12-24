// Owner-facing Korean text for one health alert batch and one recovery batch. Telegram HTML: every line is escaped.
import type { HealthFinding } from "./health-types";
import { causeKorean, headline, itemLines, jobLabel, kstTime } from "./alert-korean";
import type { AlertItem } from "./alert-korean";
import { formatTelegram } from "../integrations/notify/telegram-format";

/** The last collection's own reason decides the meaning; only a real shortage means no historical-low deals. */
function dealSlot(result: string | undefined): { readonly cause: string; readonly person: boolean } {
  const reason = result?.split("/")[1] ?? "";
  if (reason === "collection_hourly_limit") return { cause: "1시간 수집 제한에 걸림 (상품 유무와 무관)", person: false };
  if (reason === "not_enough_historical_low") return { cause: "조건에 맞는 핫딜이 없어 이번 수집은 특가 없음", person: false };
  return { cause: "수집 결과가 없고 이유가 기록되지 않음", person: true };
}

function failureCause(finding: Extract<HealthFinding, { readonly kind: "job_failure" }>): string {
  if (finding.timedOut === true) return "제한 시간을 넘겨 강제 종료됨";
  if (finding.exitCode === 75) return "다른 작업이 잠금을 오래 잡고 있음";
  // Most specific code first: the CLI's detail, its stop reason, its status, then the scheduler's own error.
  const codes = [...(finding.result?.split("/").reverse() ?? []), finding.error];
  return causeKorean(codes) ?? (finding.error ? "작업을 시작하거나 끝내지 못함" : "작업이 오류로 끝남 (원인 기록 없음)");
}

const POST_SLOT_LABELS: Readonly<Record<string, { readonly subject: string; readonly deadline: string }>> = {
  card: { subject: "카드뉴스가", deadline: "21:30" }, deal: { subject: "특가가", deadline: "22:00" },
  webtoon: { subject: "웹툰이", deadline: "22:30" }, story: { subject: "썰 글이", deadline: "23:00" },
};

/** One finding as the fixed item plus the short state word used in the headline. */
function describe(finding: HealthFinding): AlertItem & { readonly state: string } {
  const title = jobLabel(finding.job), since = finding.since === undefined ? {} : { since: finding.since };
  switch (finding.kind) {
    case "job_failure":
      return { title, ...since, state: "멈춤", what: `${finding.count ?? "여러"}번 연속 실패`, cause: failureCause(finding), person: true };
    case "deferred_streak":
      return { title, ...since, state: "지연", what: `${finding.count ?? "여러"}번 연속 순서를 못 받아 건너뜀`, person: false,
        cause: finding.result === "in_command" ? "작업 안에서 계정·저장소를 다른 작업이 쓰는 중"
          : finding.result === "lock_wait" ? "다른 작업이 공유 잠금을 계속 쓰는 중" : "다른 작업과 계속 겹침 (대기 종류 섞임)" };
    case "stale_outcome":
      return { title, ...since, state: "멈춤", what: `${finding.count ?? "여러"}분째 끝난 실행 없음`,
        cause: "스케줄러가 멈췄거나 실행이 끝나지 않음", person: true };
    case "deal_slot_empty":
      return { title, ...since, state: "특가 없음", what: "수집 2번 연속 상품 없음", ...dealSlot(finding.result) };
    case "post_slot_missed": {
      const slot = POST_SLOT_LABELS[finding.result ?? ""];
      return { title, ...since, state: "게시 안 됨", what: `오늘 ${slot?.subject ?? "예약 글이"} ${slot?.deadline ?? "마감"}까지 게시되지 않았어요`,
        cause: finding.slotState === "refused" ? "게시 전에 생성이 거절됨, 공개된 글 없음 (다시 보내지 않음)"
          : finding.slotState === "unresolved" ? "게시 결과를 알 수 없음 (다시 보내지 않음)"
          : "오늘 글이 게시도 거절도 되지 않음 (생성·미리보기·게시 중 멈춤)", person: true };
    }
    case "stale_card_claim": case "stale_deal_claim":
      return { title, ...since, state: "생성 멈춤", what: "요청이 30분 넘게 처리 중인데 초안 없음",
        cause: "생성 결과를 알 수 없음", person: true };
    case "repeated_generation_failure":
      return { title, ...since, state: "생성 반복 실패", what: `오늘 같은 원인으로 ${finding.count ?? "여러"}번 실패`,
        cause: causeKorean([finding.result?.split("/")[0]]) ?? "같은 생성 실패가 반복됨", person: true };
    case "review_mismatch":
      return { title, ...since, state: "연결 오류", what: "검토 버튼 연결이 맞지 않음",
        cause: causeKorean([finding.result]) ?? "다른 계정이나 봇에 연결됨", person: true };
    case "reply_starvation":
      return { title, ...since, state: "답글 끊김", what: "최근 4시간 댓글 좋아요는 3회 이상인데 답글 0건",
        cause: "답글 경로가 조용히 실패하는 중일 수 있음", person: true };
    case "publish_media_unavailable":
      return { title: jobLabel("approved-post"), ...since, state: "게시 차단",
        what: `공개 이미지에 ${finding.count ?? "여러"}번 연속 접근하지 못해 게시가 막혔어요`,
        cause: "게시용 공개 이미지 주소가 응답하지 않음 (웹 서버·터널 상태 확인 필요)", person: true };
    case "evidence_unavailable":
      return finding.result === "account_lock_owner_unverified"
        ? { title: "계정 잠금", ...since, state: "확인 불가", what: "계정 잠금의 소유자를 확인할 수 없음",
          cause: "소유자 기록이 없거나 손상됨 · 자동으로 회수하지 않음", person: true }
        : { title, ...since, state: "점검 불가", what: "점검 기록을 읽지 못함", cause: "기록이 없거나 손상됐거나 다른 계정 것임", person: true };
    default: { const impossible: never = finding; return impossible; }
  }
}

export function renderHealthAlert(findings: readonly HealthFinding[], now: number): string {
  const items = findings.map(describe);
  const first = [...items.filter(item => item.person), ...items.filter(item => !item.person)];
  const person = items.some(item => item.person);
  const heading = headline(person, first.map(item => `${item.title} ${item.state}`));
  const details = items.length === 1 ? items.flatMap(item => [
    ["무엇이", item.what], ["언제부터", item.since === undefined ? "확인 안 됨" : kstTime(item.since, now)], ["원인", item.cause],
  ] as const) : [];
  return formatTelegram({ kind: "점검", action: person ? "작업을 확인해 주세요" : "자동 회복을 기다려요", at: now,
    html: true, summary: heading, id: JSON.stringify(findings.map(finding => finding.id)),
    status: person ? "확인 필요" : "자동 회복 중",
    next: person ? "운영 기록을 확인해 주세요." : "다음 실행에서 다시 시도해요.",
    details, ...(items.length <= 1 ? {} : { body: items.map(item => itemLines(item, now).join("\n")).join("\n\n") }),
  });
}

export interface HealthRecovery {
  readonly job: string;
  /** Start of the earliest alerted incident and the first clean run after it, epoch ms. */
  readonly since: number;
  readonly until: number;
  /** Whether the alerted incident was only a delay (busy streak) rather than a stop. */
  readonly delayed: boolean;
}
export function renderHealthRecovery(recoveries: readonly HealthRecovery[], now: number): string {
  return formatTelegram({ kind: "점검", action: "작업이 정상으로 돌아왔어요", at: now, html: true,
    summary: recoveries.map(recovery => jobLabel(recovery.job)).join(" · "), status: "회복",
    details: recoveries.map(recovery => [jobLabel(recovery.job), `${kstTime(recovery.since, now)}~${kstTime(recovery.until, now)} ${
      recovery.delayed ? "지연" : "멈춤"} 후 회복`]),
    id: JSON.stringify(recoveries.map(({ job, since }) => [job, since])),
  });
}
