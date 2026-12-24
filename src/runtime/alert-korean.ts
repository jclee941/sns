// Shared Korean vocabulary for owner-facing error notifications (health alerts, the activity error report, GitHub issues).
// Machine codes stay in their machine-readable places (finding ids, ledger keys, issue markers); visible text uses these meanings.
import { KST_OFFSET_MS } from "../config/kst";
import type { JOBS } from "./scheduler";

const SCHEDULER_JOBS: Readonly<Record<keyof typeof JOBS, string>> = {
  exchange: "교류 교환", invitations: "교류 초대", followers: "맞팔", comments: "댓글",
  "auto-post": "자동 게시", "review-generate": "검토 생성", "card-news": "카드뉴스", "daily-life": "일상글 생성", "deal-generate": "특가 생성",
  webtoon: "웹툰 생성", "text-story": "텍스트 썰 생성",
  "deal-collect": "특가 수집", "deal-confirm": "특가 쿠팡 가격 확인", "deal-revenue": "특가 실적 수집", "review-buttons": "검토 버튼", growth: "성장 측정", "growth-browser": "UI 팔로워 측정", "token-refresh": "토큰 갱신",
  health: "상태 점검", "activity-report": "활동 보고", "performance-report": "성과 보고", "web-session-refresh": "웹 세션 갱신",
};
/** Scheduler jobs plus the retired Compose worker and command names the activity error report still reads. */
const JOB_LABELS: Readonly<Record<string, string>> = { ...SCHEDULER_JOBS,
  "approved-post": "승인 글 게시", reciprocity: "교류", "follow-back": "맞팔", publish: "게시", "autonomous-photo": "사진 게시",
  "deal-tick": "특가 생성",
};
export const jobLabel = (job: string | undefined): string => (job === undefined ? undefined : JOB_LABELS[job]) ?? "기타 작업";

/** Short plain meanings for machine codes. A code missing here is never shown; the caller falls back to a generic meaning. */
const CAUSES: Readonly<Record<string, string>> = {
  // Native reads and provider replies
  native_read_provider_rejected: "Threads가 읽기 요청을 거절함", native_read_provider_wait: "Threads가 잠시 기다리라고 응답함",
  native_read_private_profile: "비공개 프로필이라 읽을 수 없음", native_read_search_unavailable: "Threads 검색을 쓸 수 없음",
  native_read_profile_identity: "프로필 계정을 확인하지 못함",
  "1675030": "Threads가 요청을 일시적으로 거부함", "2207051": "Threads가 동작을 제한함",
  browser_error: "브라우저 작업 중 오류", closed: "브라우저 창이 닫힘", context: "브라우저 화면을 준비하지 못함",
  provider: "Threads 서버가 오류로 응답함", provider_error: "Threads 서버가 오류로 응답함", server: "Threads 서버 오류",
  rate_limit: "요청 한도 초과", action_blocked: "Threads가 동작을 제한함", web_blocked: "Threads가 웹 동작을 막음",
  checkpoint: "Threads 보안 확인 요구", checkpoint_required: "Threads 보안 확인 요구", challenge_required: "Threads 보안 확인 요구",
  login_required: "다시 로그인 필요", session_expired: "로그인 세션 만료", auth_failed: "인증 실패",
  identity: "계정을 확인하지 못함", identity_mismatch: "로그인 계정이 예상과 다름", account_mismatch: "다른 계정에 연결됨",
  bot_mismatch: "다른 텔레그램 봇에 연결됨", binding: "계정 연결을 확인하지 못함",
  contract: "Threads 응답 구조가 바뀜", response: "응답 형식이 예상과 다름", invalid_response: "응답 형식이 예상과 다름",
  network: "네트워크 연결 실패", network_error: "네트워크 연결 실패", timeout: "응답 시간 초과", deadline: "제한 시간 초과",
  api_error: "API 오류", missing_data: "필요한 정보가 없음", invalid_input: "입력값이 올바르지 않음", exception: "예기치 못한 오류",
  // Effect confirmation
  browser_confirmation: "반영 여부를 화면에서 확인하지 못함", unconfirmed: "반영 여부를 확인하지 못함", uncertain: "결과를 확인하지 못함",
  receipt_unconfirmed: "반영 여부를 확인하지 못함", receipt_mismatch: "반영 결과가 요청과 다름", canonical_receipt: "반영 여부를 확인하지 못함",
  parent_receipt: "원글 반영 여부를 확인하지 못함", relation_not_confirmed: "팔로우 관계를 확인하지 못함",
  canonical_target_changed: "대상 게시물이 바뀜", like_not_observed: "좋아요가 반영되지 않음", repost_not_observed: "리포스트가 반영되지 않음",
  // Content generation
  generation_failed: "글 생성 실패", text_generation_failed: "글 생성 실패", duplicate_caption: "이전 글과 문구가 겹침",
  invalid_flow_photo: "사진 결과가 올바르지 않음",
  media_unavailable: "공개 이미지 주소에 접근하지 못함",
  // Scheduler, locks and local state
  flock_wait_expired: "다른 작업이 잠금을 오래 잡고 있음", flock_failed: "잠금을 얻지 못함", descriptor: "잠금 파일을 확인하지 못함",
  inode: "잠금 파일을 확인하지 못함", ownership: "잠금 소유자를 확인하지 못함", publish_gate_failed: "게시 대기열을 확인하지 못함",
  spawn_failed: "작업 프로그램을 시작하지 못함", child_wait_failed: "작업 종료를 확인하지 못함",
  admission_stream_failed: "작업 기록을 쓰지 못함", outcome_stream_failed: "작업 기록을 쓰지 못함",
  state_conflict: "저장 상태 충돌", state_io: "상태 파일을 읽거나 쓰지 못함", clock_rollback: "서버 시계가 뒤로 감",
  cleanup: "마무리 정리 실패", operation_failed: "작업 실패", program_contract: "작업 결과 형식 오류", worker_result: "작업 결과 오류",
  worker_failed: "작업 프로세스 실패", command: "명령 실패", audit_required: "사람 점검이 필요한 상태",
  // Telegram, Slack and the error reporter itself
  telegram_unavailable: "텔레그램에 연결하지 못함", slack_config: "슬랙 설정이 올바르지 않음",
  slack_unavailable: "슬랙에 연결하지 못함", slack_wait: "슬랙 요청 한도로 대기 중",
  source_unavailable: "로그를 읽지 못함", invalid_state: "보고 상태 파일 손상",
  algumon_challenge_blocked: "알구몬 봇 확인 차단으로 수집 일시 중단",
  history_conflict: "보고 기록 충돌", lock_required: "보고 잠금 없이 저장 시도",
  SNS_WRITES_PAUSED: "운영 설정으로 쓰기를 멈췄어요.",
};
export function causeKorean(codes: readonly (string | number | null | undefined)[]): string | undefined {
  for (const code of codes) if (code !== null && code !== undefined && Object.hasOwn(CAUSES, String(code))) return CAUSES[String(code)];
  return undefined;
}
/** Causes that do not clear by retrying: an account, login, binding or local-state problem a person must look at. */
const HUMAN_CAUSES: ReadonlySet<string> = new Set(["identity", "identity_mismatch", "account_mismatch", "bot_mismatch", "binding",
  "checkpoint", "checkpoint_required", "challenge_required", "login_required", "session_expired", "auth_failed", "audit_required",
  "invalid_state", "history_conflict", "lock_required", "state_io", "state_conflict", "clock_rollback", "ownership", "descriptor", "inode",
  "media_unavailable"]);
export const needsPerson = (codes: readonly (string | number | null | undefined)[]): boolean =>
  codes.some(code => code !== null && code !== undefined && HUMAN_CAUSES.has(String(code)));

export const NEXT_AUTO = "자동 재시도 · 다음 실행에서 다시 시도함";
export const NEXT_PERSON = "사람 확인 필요 · 자동으로 풀리지 않음";

/** KST HH:MM, with MM/DD when the instant falls on another KST day than `now`. */
export function kstTime(at: number, now: number): string {
  const kst = (value: number) => new Date(value + KST_OFFSET_MS).toISOString();
  const value = kst(at), time = value.slice(11, 16);
  return value.slice(0, 10) === kst(now).slice(0, 10) ? time : `${value.slice(5, 7)}/${value.slice(8, 10)} ${time}`;
}

/** First line: severity and what to do. One item names itself; several name the first and count the rest. */
export function headline(person: boolean, subjects: readonly string[]): string {
  const subject = subjects.length === 1 ? subjects[0]! : `${subjects[0] ?? "SNS"} 외 ${subjects.length - 1}건`;
  return person ? `🔴 ${subject} · 확인 필요` : `🟡 ${subject} · 자동 회복 중`;
}

export interface AlertItem {
  readonly title: string;
  readonly what: string;
  readonly since?: number;
  readonly cause: string;
  readonly person: boolean;
}
/** The fixed per-item layout: title, then 무엇이 → 언제부터 → 원인 → 다음. Plain text; HTML callers escape it. */
export function itemLines(item: AlertItem, now: number): string[] {
  return [item.title, `무엇이: ${item.what}`, `언제부터: ${item.since === undefined ? "확인 안 됨" : kstTime(item.since, now)}`,
    `원인: ${item.cause}`, `다음: ${item.person ? NEXT_PERSON : NEXT_AUTO}`];
}
