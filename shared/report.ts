// 세 모델 통합 뉴스·유튜브 보고서 — 수집기(봇 홈 collector)와 price 서버·화면이 함께 쓰는 형식.
//
// 수집기는 실행마다 `runs/<runId>/report.json`(이 형식)을 남기고, price 는 그 파일을 그대로 읽어
// '보고서' 탭과 메일·문자 본문을 만든다. 필드를 바꾸면 이미 쌓인 실행 기록과의 호환을 함께 본다
// (version 으로 구분한다).

export type DailyReportModelOutcome = "success" | "skipped-limit" | "skipped-error";

export const DAILY_REPORT_OUTCOME_LABEL: Record<DailyReportModelOutcome, string> = {
  success: "성공",
  "skipped-limit": "한도로 건너뜀",
  "skipped-error": "오류로 건너뜀(조치 필요)",
};

/** 칩·문자 요약에 쓰는 더 짧은 모델 이름("Gemini 4 Neon" → "Neon"). 2026-12-21 09:00 보고서의 "Gemini Helium" 도 "Helium" 으로 줄인다. */
export function compactModelLabel(label: string): string {
  return label.replace(/^Claude |^Gemini (?:4 )?/, "");
}

export interface DailyReportModel {
  key: string;
  /** 표시명(예: "Claude Opus 5.6"). */
  label: string;
  /** 요청한 모델 ID. */
  model: string;
  /** 응답에 찍힌 실제 모델 ID. */
  actualModels: string[];
  outcome: DailyReportModelOutcome;
  reason: string;
  newsCount: number;
  youtubeCount: number;
  toolCalls: number;
}

export interface DailyReportEntry {
  /**
   * 항목의 안정 키(영상 `yt:<ID>`, 기사 정규화 URL). 2026-11-23 이전 실행에는 없다 — price 가 같은 규칙으로 만든다.
   */
  key?: string;
  /** 유튜브: 영상 ID·채널 핸들(제외·본영상·채널 차단 동작용). */
  videoId?: string | null;
  channelHandle?: string | null;
  kind: "news" | "youtube";
  categoryKey: string;
  categoryLabel: string;
  title: string;
  summary: string;
  /** 뉴스 출처명 또는 유튜브 채널명. */
  source: string;
  /**
   * 원래 기사 주소. 2026-11-28 이전 실행·주소를 풀지 못한 항목은 검색 경유 주소(shared/redirect-url.ts)일 수 있다 —
   * 화면·메일은 그때 '원래 주소 확인 불가'로 표시한다(price 는 link-resolutions.json 으로 푼 주소를 덧씌운다).
   */
  url: string | null;
  /** url 이 풀지 못한 경유 주소일 때 검색 결과에 적혀 있던 원래 사이트 도메인(있으면). */
  sourceDomain?: string | null;
  /** 발행일·업로드일 YYYY-MM-DD. */
  date: string;
  /** 발행·업로드 시각(로컬 오프셋 ISO). 예전 실행·시각 미확인이면 없음/null. */
  publishedAt?: string | null;
  /** 시각을 확인하지 못하고 날짜만으로 조사 구간 안이라고 판정했다(표시용). */
  timeApprox?: boolean;
  /** 이 항목을 찾은 모델 표시명. */
  foundBy: string[];
  /** 대표가 아닌 출처. domain: link 가 풀지 못한 경유 주소일 때 원래 사이트 도메인(있으면). */
  secondary: { label: string; link: string; domain?: string | null }[];
  /** 모델 간 근거 차이(없으면 빈 문자열). */
  conflict: string;
  /** 이전 보고서에 일부가 실렸고 새 출처가 붙은 업데이트. */
  update: boolean;
}

export interface DailyReportSection {
  key: string;
  label: string;
  items: DailyReportEntry[];
}

export interface DailyReportCounts {
  before: number;
  /** 사용자 취합 제외(뉴스 제외 사이트·유튜브 채널 차단·제외 영상)로 통합 단계에서 거른 건수. 예전 실행에는 없다. */
  excludedByUser?: number;
  /** 조사 구간(실행 시점 기준, 시각 단위) 밖이라 통합 단계에서 거른 건수. 예전 실행에는 없다. */
  outOfWindow?: number;
  afterMerge: number;
  alreadyReported: number;
  reported: number;
  seedsOnly: number;
}

export interface DailyReportJson {
  version: 1;
  runId: string;
  /** 누가 돌렸나(price:schedule · price:catchup · price:manual · cli). */
  trigger: string;
  preview: boolean;
  startedAt: string;
  finishedAt: string;
  /** 성공 모델이 1개 이상이면 true. */
  ok: boolean;
  successCount: number;
  modelCount: number;
  models: DailyReportModel[];
  editor: { label: string | null; model: string | null; ok: boolean; note: string };
  /** 핵심 요약(편집기 요약이 없으면 대표 제목 몇 개). 새 항목이 없으면 빈 배열. */
  highlights: string[];
  counts: DailyReportCounts;
  coverage: {
    /** 직전 성공 보고 시각(증분 기준). 첫 실행이면 null. */
    lastSuccessAt: string | null;
    /** 예전(2026-11-23 이전) 실행: 유튜브 신선도 일수. */
    freshDays?: number;
    /** 유튜브 조사 기간(시간). */
    freshHours?: number;
    /** 실행 시점 기준 조사 구간(시각 단위, ISO). 예전 실행에는 없다. */
    windows?: {
      news: { from: string; to: string; hours: number };
      youtube: { from: string; to: string; hours: number };
    };
    /** 뉴스 수집 범위(최근 24시간) 밖이라 확인하지 못한 구간. 없으면 null. */
    gap: { from: string; to: string } | null;
    geekNews: { ok: boolean; count: number; since: string; until: string; error: string | null };
  };
  news: DailyReportSection[];
  youtube: DailyReportSection[];
  /** 세 모델 모두 고르지 않은 추천 채널 신규 업로드(RSS 기준). */
  seedsOnly: { title: string; channel: string; date: string; url: string; categoryLabel: string }[];
  /** 원자료 수집에 실패한 출처. */
  sourceFailures: { label: string; error: string }[];
}

// ── price API ──

/** 화면용 항목: report.json 항목 + 사용자 동작 반영(이동·상태). */
export interface DailyReportEntryView extends DailyReportEntry {
  key: string;
  /** 사용자가 옮겼으면 원래 카테고리 key. */
  movedFrom?: string;
  /**
   * 지금 기준 사용자 상태. 영상: 본영상·제외 영상·차단 채널(전역/그 카테고리)·추천 채널, 기사: 취합 제외 사이트.
   * 제외·차단·제외 사이트 항목은 화면이 기본으로 숨긴다(다음 실행부터 취합에서도 빠진다).
   */
  state: { watched?: boolean; dismissed?: boolean; blocked?: boolean; recommended?: boolean; excluded?: boolean };
}

export interface DailyReportSectionView {
  key: string;
  label: string;
  items: DailyReportEntryView[];
}

/** GET /api/report/runs/:id 의 report — report.json 위에 사용자 동작을 얹은 보기. */
export interface DailyReportRunView extends Omit<DailyReportJson, "news" | "youtube"> {
  news: DailyReportSectionView[];
  youtube: DailyReportSectionView[];
}

/** 보고서 목록 1행(GET /api/report). */
export interface DailyReportRunSummary {
  runId: string;
  trigger: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  successCount: number;
  modelCount: number;
  models: { key: string; label: string; outcome: DailyReportModelOutcome }[];
  counts: DailyReportCounts;
  highlights: string[];
  /** price 가 이 실행 결과로 메일·문자를 보냈는지(보낸 채널만). 메일은 두 통을 모두 보냈을 때의 시각. */
  delivered: { email?: string; imessage?: string };
  /** 메일별 발송 상태(2026-12-25 부터 뉴스·유튜브 두 통). 그 전 회차에는 없다. */
  mails?: DailyReportMailState[];
  /**
   * 보내려다 실패한 채널(그 뒤 다시 보내 성공하면 지운다). 2026-12-06 부터 기록 — 예전 서버 응답에는 없을 수 있다.
   * 예: 메시지 앱이 멈춰 문자가 시간 초과로 실패(2026-12-03~04).
   */
  deliveryFailures?: DailyReportDeliveryFailures;
}

/** 한 회차를 나눠 보내는 메일(보내는 순서). 유튜브 메일은 영상·추천 업로드가 있을 때만 보낸다. */
export const DAILY_REPORT_MAIL_KINDS = ["news", "youtube"] as const;
export type DailyReportMailKind = (typeof DAILY_REPORT_MAIL_KINDS)[number];
export const DAILY_REPORT_MAIL_LABEL: Record<DailyReportMailKind, string> = { news: "뉴스", youtube: "유튜브" };

/** 메일 한 통의 발송 상태. sentAt 이 null 이면 아직 못 보냈다. */
export interface DailyReportMailState {
  kind: DailyReportMailKind;
  sentAt: string | null;
}

/** 채널별 발송 실패 — 시각(ISO)과 사람이 읽는 사유(본문·주소 없음). */
export interface DailyReportDeliveryFailures {
  email?: { at: string; reason: string };
  imessage?: { at: string; reason: string };
}

/** 메일·문자 채널 상태(화면 표시용). 비밀값·주소는 싣지 않는다. */
export interface DailyReportChannelState {
  /** 보고서 탭 스위치. */
  enabled: boolean;
  /** .env·계정 연결까지 갖춰져 실제로 보낼 수 있는가. */
  ready: boolean;
  /** ready 가 아니면 그 이유. */
  problem: string | null;
}

export interface DailyReportListResponse {
  runs: DailyReportRunSummary[];
  /** 지금 price 가 수집기를 돌리는 중이면 그 시작 정보. */
  running: { trigger: string; startedAt: string } | null;
  lastAttempt: DailyReportAttempt | null;
  channels: { email: DailyReportChannelState; imessage: DailyReportChannelState };
  /** 수집기 위치·빌드 정보(진단용). */
  collector: { available: boolean; commit: string | null; builtAt: string | null };
  /**
   * 실행 기록 보관 기간(일, 대시보드 report.retentionDays — 기본 7). 이보다 오래된 실행은 수집기가 다음 실행 끝에 지운다
   * (최신·직전 성공 실행은 남김). 예전 서버 응답에는 없을 수 있다.
   */
  retentionDays?: number;
}

/** price 가 마지막으로 수집기를 돌린 결과. */
export interface DailyReportAttempt {
  at: string;
  finishedAt: string;
  trigger: string;
  ok: boolean;
  runId: string | null;
  /** 다른 실행(Orca 자동화 등)이 진행 중이어서 그 결과를 이어받았는가. */
  adopted: boolean;
  error: string | null;
}
