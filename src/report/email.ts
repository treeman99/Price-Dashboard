/**
 * 세 모델 통합 보고서 — 메일·문자 본문 만들기(순수 함수, 발송하지 않는다. 발송은 deliver.ts).
 *
 * 2026-12-25 부터 한 회차를 메일 두 통으로 나눈다(사용자 결정): 뉴스 메일(핵심 요약·모델별 상태·뉴스)과 유튜브 메일
 * (유튜브 동향·추천 채널 신규 업로드). 한 통일 때 15회 중 7회가 Gmail 이 자르는 약 102KB 를 넘어 유튜브가 안 보였다.
 * 크기는 세 가지로 줄인다.
 *  - 항목마다 되풀이되던 인라인 스타일을 <head> 의 <style> 한 곳으로 옮긴다. 전달한 메일처럼 <style> 이 지워져도
 *    글과 링크는 모두 남고, 화면 폭을 넘기지 않게 하는 word-break 만은 인라인으로 둔다.
 *  - 제목과 주소가 같은 '원문 보기'·'영상 보기' 링크를 싣지 않는다(제목이 그 링크다).
 *  - 그래도 95KB 를 넘는 메일만 보조 출처 → 긴 요약 → 항목 수 순으로 95KB 아래가 될 때까지 줄이고, 메일 끝에 적는다.
 */
import { config } from "../config.ts";
import { formatWindowKst, kstShort as kstClock } from "../util/recency.ts";
import { escapeAttr, escapeHtml, safeHref } from "../notify/html.ts";
import { linkSite, UNRESOLVED_LINK_LABEL } from "../../shared/redirect-url.ts";
import {
  breakLongRuns,
  dataTable,
  emailDocument,
  emptyLine,
  HAIRLINE,
  INK,
  INK_80,
  metaLine,
  MUTED,
  notice,
  sectionHeader,
  statusTag,
  strong,
  subHeader,
  textLink,
  TNUM,
  type TagTone,
} from "../notify/email-kit.ts";
import {
  compactModelLabel,
  DAILY_REPORT_MAIL_KINDS,
  DAILY_REPORT_OUTCOME_LABEL,
  type DailyReportEntry,
  type DailyReportJson,
  type DailyReportMailKind,
  type DailyReportModelOutcome,
  type DailyReportSection,
} from "../../shared/report.ts";

/** 메일 한 통의 HTML 상한(UTF-8 바이트). Gmail 이 자르는 지점은 자료마다 100,000바이트~105KB 라 그 안쪽으로 잡는다. */
export const MAIL_MAX_BYTES = 95 * 1024;

/** 추천 채널 신규 업로드는 이만큼만 싣는다. */
const SEEDS_MAX = 20;
/** 항목 하나에 싣는 보조 출처 상한(줄이지 않을 때). */
const SECONDARY_MAX = 4;

const KST = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** "11. 23. 09:02" 형태(Asia/Seoul). */
function kstShort(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : KST.format(d);
}

/** 수집 시작일(로컬) YYYY-MM-DD. 메일 제호 날짜에 쓴다. */
function ymd(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const itemCount = (secs: DailyReportSection[]) => secs.reduce((a, s) => a + s.items.length, 0);

function newItemCount(r: DailyReportJson): { news: number; youtube: number } {
  return { news: itemCount(r.news), youtube: itemCount(r.youtube) };
}

const OUTCOME_TONE: Record<DailyReportModelOutcome, TagTone> = {
  success: "success",
  "skipped-limit": "warn",
  "skipped-error": "error",
};

/** 대시보드 보고서 탭 주소. */
export function reportDashboardUrl(): string {
  return `http://localhost:${config.port}/#report`;
}

/**
 * 이 보고서가 내보낼 메일들(보내는 순서). 뉴스 메일은 늘 있다 — 뉴스가 0건이어도 핵심 요약·모델별 상태를 싣는다.
 * 유튜브 메일은 영상이나 추천 채널 신규 업로드가 1건이라도 있을 때만(통합 실패 회차에는 둘 다 없다).
 */
export function reportMailKinds(r: DailyReportJson): DailyReportMailKind[] {
  const hasVideo = r.ok && newItemCount(r).youtube + r.seedsOnly.length > 0;
  return DAILY_REPORT_MAIL_KINDS.filter((k) => k === "news" || hasVideo);
}

/**
 * 메일 제목. 뉴스 메일은 예전 보고서 메일과 같은 제목이다 — 사용자의 다른 도구가 '🗞️ IT 보고서'로 찾는다.
 * 유튜브 메일에는 그 도구가 잘못 집지 않게 'IT 보고서'라는 말을 넣지 않는다.
 */
export function reportSubject(r: DailyReportJson, kind: DailyReportMailKind = "news"): string {
  const c = newItemCount(r);
  if (kind === "youtube") return `▶️ IT 유튜브 ${kstShort(r.startedAt)} · 영상 ${c.youtube}`;
  const state = !r.ok ? " — 통합 실패" : r.successCount < r.modelCount ? ` — ${r.modelCount}개 중 ${r.successCount}개 모델` : "";
  return `🗞️ IT 보고서 ${kstShort(r.startedAt)} · 뉴스 ${c.news} · 영상 ${c.youtube}${state}`;
}

/** 발행·업로드 시각 "11. 23. 08:30" — 시각을 모르면 날짜(시각 미확인). */
function entryWhen(e: DailyReportEntry): string {
  if (e.publishedAt && !e.timeApprox) return kstClock(e.publishedAt);
  return e.timeApprox ? `${e.date}(시각 미확인)` : e.date;
}

/** 수집 범위 한 줄(정확한 시각 구간). 예전 실행에는 구간 기록이 없다. */
function coverageText(r: DailyReportJson, kind: DailyReportMailKind): string {
  const w = r.coverage.windows?.[kind];
  if (!w) return "";
  const [name, unit] = kind === "news" ? ["뉴스", "발행"] : ["유튜브", "업로드"];
  return `수집 범위: ${name} ${escapeHtml(formatWindowKst({ start: w.from, end: w.to }))}(실행 시점 기준, ${unit} 시각 단위). `;
}

// ── 항목 행 ──────────────────────────────────────────────────────────────────

/** 항목 행 스타일. 줄 묶음(ROWS_OPEN)이 글자 크기·색을 물려주므로 이것이 지워져도 읽힌다. */
const ROW_CSS =
  `.r{padding:14px 0;border-bottom:1px solid ${HAIRLINE}}` +
  `.r p{margin:8px 0 0}` +
  `.r .t{margin:0;font-size:15px;line-height:1.45;color:${INK}}.t b{font-weight:600}` +
  `.r .m{margin:4px 0 0;${TNUM}}` +
  `.r .s{font-size:14px;line-height:1.65;color:${INK_80}}` +
  `.r a{color:${MUTED};text-underline-offset:3px}` +
  `.r .t a{color:${INK};text-decoration:none}`;
const ROWS_OPEN = `<div style="font-size:12.5px;color:${MUTED}">`;

/** 행 안의 링크(모양은 ROW_CSS). href 는 safeHref 를 통과한 값, label 은 텍스트. */
function rowLink(href: string, label: string): string {
  return `<a href="${escapeAttr(href)}">${breakLongRuns(escapeHtml(label))}</a>`;
}

const joinDots = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join("&nbsp;· ");

/** 기사·영상 한 줄: 제목(원래 주소로 가는 링크)·메타·요약·덧붙임. meta·summary·after 는 html. */
function row(o: { title: string; href: string | null; lead?: string; meta: string; summary?: string; after?: string }): string {
  const title = o.href ? rowLink(o.href, o.title) : breakLongRuns(escapeHtml(o.title));
  return (
    `<div class="r"><p class="t">${o.lead ? `${o.lead} ` : ""}<b>${title}</b></p><p class="m">${o.meta}</p>` +
    `${o.summary ? `<p class="s">${o.summary}</p>` : ""}${o.after ? `<p>${o.after}</p>` : ""}</div>`
  );
}

/**
 * 뉴스·영상 항목 한 줄. 영상 섬네일은 화면(보고서 탭)에서만 보여 주고 메일에는 싣지 않는다 — 크기 때문이다
 * (2026-11-28 사용자 결정).
 */
function entryRow(e: DailyReportEntry): string {
  const isVideo = e.kind === "youtube";
  // 기사: 원래 사이트 도메인(검색 경유 주소를 못 풀었으면 '원래 주소 확인 불가' + 아는 도메인).
  const site = isVideo ? null : linkSite(e.url, e.sourceDomain);
  const siteText = !site
    ? null
    : site.unresolved
      ? `${site.domain ? `${site.domain} · ` : ""}${UNRESOLVED_LINK_LABEL}`
      : site.domain;
  const secondary = e.secondary.map((s) => {
    const h = safeHref(s.link);
    const x = linkSite(s.link, s.domain);
    const note = x.unresolved ? ` (${escapeHtml(x.domain ? `${x.domain} · ` : "")}${UNRESOLVED_LINK_LABEL})` : "";
    return (h ? rowLink(h, s.label) : breakLongRuns(escapeHtml(s.label))) + note;
  });
  return row({
    title: e.title,
    href: safeHref(e.url),
    lead: e.update ? statusTag("새 출처", "info") : undefined,
    meta: joinDots([
      breakLongRuns(escapeHtml(e.source)),
      siteText ? breakLongRuns(escapeHtml(siteText)) : null,
      breakLongRuns(escapeHtml(`${isVideo ? "업로드" : "발행"} ${entryWhen(e)}`)),
      `찾은 모델 ${escapeHtml(e.foundBy.join(", "))}`,
    ]),
    summary: breakLongRuns(escapeHtml(e.summary)),
    after: [
      secondary.length ? `보조 출처: ${secondary.join(" · ")}` : "",
      e.conflict ? `⚠️ 근거 차이: ${breakLongRuns(escapeHtml(e.conflict))}` : "",
    ]
      .filter(Boolean)
      .join("&nbsp;&nbsp;· "),
  });
}

// ── 줄이기 ───────────────────────────────────────────────────────────────────

interface TrimLevel {
  secondary: number;
  sentences: number;
  perCategory: number;
}

/** 95KB 를 넘을 때 차례로 적용하는 단계. 앞 단계를 품는다(덜 중요한 것부터). 0번은 줄이지 않은 모양. */
const TRIM_LEVELS: TrimLevel[] = [
  { secondary: SECONDARY_MAX, sentences: Infinity, perCategory: Infinity },
  { secondary: 1, sentences: Infinity, perCategory: Infinity },
  { secondary: 1, sentences: 2, perCategory: Infinity },
  { secondary: 0, sentences: 2, perCategory: Infinity },
  { secondary: 0, sentences: 2, perCategory: 10 },
];

interface TrimmedSection extends DailyReportSection {
  /** 싣지 못한 건수. */
  hidden: number;
}

/** 단계에 맞춰 줄인 칸과, 실제로 줄어든 것의 설명(없으면 빈 배열). 원본은 고치지 않는다. */
function trimSections(secs: DailyReportSection[], level: TrimLevel): { sections: TrimmedSection[]; removed: string[] } {
  let sources = 0;
  let summaries = 0;
  let items = 0;
  const sections = secs.map((s) => {
    const kept = s.items.slice(0, level.perCategory).map((e) => {
      const secondary = e.secondary.slice(0, level.secondary);
      sources += Math.min(e.secondary.length, SECONDARY_MAX) - secondary.length;
      const sentences = e.summary.split(/(?<=[.!?])\s+/);
      const cut = sentences.length > level.sentences;
      if (cut) summaries++;
      return { ...e, secondary, summary: cut ? `${sentences.slice(0, level.sentences).join(" ")} …` : e.summary };
    });
    const hidden = s.items.length - kept.length;
    items += hidden;
    return { ...s, items: kept, hidden };
  });
  const removed = [
    sources ? `보조 출처 ${sources}개` : "",
    summaries ? `요약 ${summaries}건의 뒷부분` : "",
    items ? `항목 ${items}건` : "",
  ].filter(Boolean);
  return { sections, removed };
}

// ── 메일 ─────────────────────────────────────────────────────────────────────

export interface ReportMailOptions {
  /** 같은 회차 문자(iMessage) 발송이 실패했으면 그 사유 — 뉴스 메일 맨 위에 알린다(문자 대신 메일로라도 알게). */
  smsFailure?: string;
  /** 그 문자를 자동으로 다시 보낼 예정이면 언제인지("5분·20분 뒤") — 안내 문구에 싣는다. */
  smsRetry?: string;
}

export interface ReportMail {
  kind: DailyReportMailKind;
  subject: string;
  html: string;
  /** html 의 UTF-8 바이트. */
  bytes: number;
  /** 95KB 를 넘어 줄였으면 그 내역, 아니면 null. */
  trim: { step: number; fromBytes: number; removed: string[] } | null;
}

function sectionsHtml(title: string, secs: DailyReportSection[], level: TrimLevel): { html: string; removed: string[] } {
  const total = itemCount(secs);
  const { sections, removed } = trimSections(secs, level);
  let html = sectionHeader({ title, count: total });
  if (!total) return { html: html + emptyLine("새 항목 없음"), removed };
  for (const s of sections) {
    const more = s.hidden ? `<div class="r"><p>나머지 ${s.hidden}건은 ${rowLink(reportDashboardUrl(), "대시보드 보고서 탭")}에서</p></div>` : "";
    html += subHeader(s.label, { count: s.items.length + s.hidden }) + ROWS_OPEN + s.items.map(entryRow).join("") + more + "</div>";
  }
  return { html, removed };
}

function trimNote(removed: string[]): string {
  if (!removed.length) return "";
  return notice(
    `메일이 길어 Gmail 에서 잘리지 않게 줄였습니다(뺀 것: ${escapeHtml(removed.join(", "))}). 전체는 ${textLink(reportDashboardUrl(), "대시보드 보고서 탭")}에서 볼 수 있습니다.`
  );
}

function newsMailHtml(r: DailyReportJson, level: TrimLevel, opts: ReportMailOptions): { html: string; removed: string[] } {
  const c = newItemCount(r);
  const parts: string[] = [];
  let removed: string[] = [];

  if (opts.smsFailure) {
    const retry = opts.smsRetry
      ? `${opts.smsRetry} 자동으로 다시 보내 봅니다(성공하면 보고서 탭의 실패 표시가 사라집니다). 그래도 안 되면 `
      : "";
    parts.push(
      notice(
        `<strong>문자(iMessage) 발송 실패</strong> — ${breakLongRuns(escapeHtml(opts.smsFailure.slice(0, 300)))}. ` +
          `${retry}보고서 탭에서 이 보고서를 열고 [문자로 보내기]로 다시 보낼 수 있습니다.`,
        "warn"
      )
    );
  }
  if (!r.ok) {
    parts.push(notice("세 모델이 모두 건너뛰어 이번 보고서를 만들지 못했습니다. 다음 실행이 같은 구간을 다시 수집합니다.", "error"));
  } else if (r.successCount < r.modelCount) {
    const skipped = r.models.filter((m) => m.outcome !== "success").map((m) => m.label);
    parts.push(notice(`부분 결과: ${r.modelCount}개 모델 중 ${r.successCount}개 성공 (건너뜀: ${escapeHtml(skipped.join(", "))})`, "warn"));
  }
  const action = r.models.filter((m) => m.outcome === "skipped-error");
  if (action.length) {
    parts.push(
      notice(`<strong>조치 필요</strong> — ${action.map((m) => `${escapeHtml(m.label)}: ${escapeHtml(m.reason.slice(0, 200))}`).join(" / ")}`, "error")
    );
  }

  // 핵심 요약
  if (r.ok) {
    parts.push(sectionHeader({ title: "핵심 요약", first: true }));
    parts.push(
      r.highlights.length
        ? `<ul style="margin:8px 0 0;padding-left:20px">${r.highlights.map((h) => `<li style="margin:4px 0">${breakLongRuns(escapeHtml(h))}</li>`).join("")}</ul>`
        : emptyLine("직전 보고 이후 새 항목이 없습니다.")
    );
    // 유튜브는 다른 메일로 — 어디서 볼지 알린다.
    const seeds = r.seedsOnly.length ? `, 추천 채널 신규 업로드 ${r.seedsOnly.length}건` : "";
    parts.push(
      notice(
        reportMailKinds(r).includes("youtube")
          ? `유튜브는 따로 보냅니다: ‘▶️ IT 유튜브’ 메일(영상 ${c.youtube}건${seeds}).`
          : "이번 회차에는 새 영상이 없어 유튜브 메일을 보내지 않았습니다."
      )
    );
  }

  // 모델별 상태
  parts.push(sectionHeader({ title: "모델별 상태", first: !r.ok }));
  parts.push(
    dataTable(
      [{ label: "모델" }, { label: "상태" }, { label: "뉴스/영상", align: "right" }],
      r.models.map((m) => [
        `${escapeHtml(m.label)}<div style="margin-top:2px;font-size:12px;color:#6c6860">${escapeHtml(m.model)}${
          m.actualModels.length && m.actualModels.join(",") !== m.model ? ` → ${escapeHtml(m.actualModels.join(", "))}` : ""
        }</div>`,
        `${statusTag(DAILY_REPORT_OUTCOME_LABEL[m.outcome], OUTCOME_TONE[m.outcome])}${
          m.reason ? `<div style="margin-top:4px;font-size:12px;color:#6c6860">${breakLongRuns(escapeHtml(m.reason.slice(0, 160)))}</div>` : ""
        }`,
        m.outcome === "success" ? `${m.newsCount} / ${m.youtubeCount}` : "-",
      ])
    )
  );

  if (r.ok) {
    const news = sectionsHtml("주요 뉴스", r.news, level);
    parts.push(news.html);
    removed = news.removed;
  }

  if (r.sourceFailures.length || r.coverage.gap) {
    parts.push(sectionHeader({ title: "수집 실패·확인 불가" }));
    if (r.coverage.gap) {
      parts.push(
        emptyLine(`범위 공백: ${kstShort(r.coverage.gap.from)} ~ ${kstShort(r.coverage.gap.to)} 구간은 뉴스 수집 범위(최근 24시간) 밖이라 확인하지 못했습니다.`)
      );
    }
    for (const f of r.sourceFailures.slice(0, 10)) parts.push(emptyLine(`${f.label}: ${f.error}`));
  }
  parts.push(trimNote(removed));

  const html = emailDocument({
    tab: "report",
    title: "IT 뉴스·유튜브 통합 보고서",
    date: ymd(r.startedAt),
    meta: metaLine([
      `보고 ${strong(escapeHtml(kstShort(r.startedAt)))}`,
      `모델 ${strong(`${r.successCount}/${r.modelCount}`)} 성공`,
      `새 뉴스 ${strong(String(c.news))}`,
      `새 영상 ${strong(String(c.youtube))}`,
      r.editor.label ? `편집 ${escapeHtml(r.editor.label)}` : null,
    ]),
    css: ROW_CSS,
    body: parts.join(""),
    footnote:
      `${coverageText(r, "news")}직전 보고 이후 새 항목만 싣습니다(뉴스·유튜브 합계: 통합 전 ${r.counts.before}건 → 통합 후 ${r.counts.afterMerge}건, ` +
      `이미 보고 ${r.counts.alreadyReported}건 제외).`,
  });
  return { html, removed };
}

function youtubeMailHtml(r: DailyReportJson, level: TrimLevel): { html: string; removed: string[] } {
  const c = newItemCount(r);
  const videos = sectionsHtml("유튜브 동향", r.youtube, level);
  const parts = [videos.html];
  if (r.seedsOnly.length) {
    parts.push(sectionHeader({ title: "추천 채널 신규 업로드", count: r.seedsOnly.length, note: "모델 미선정 · RSS 기준" }));
    parts.push(
      ROWS_OPEN +
        r.seedsOnly
          .slice(0, SEEDS_MAX)
          .map((v) =>
            row({
              title: v.title,
              href: safeHref(v.url),
              meta: joinDots([breakLongRuns(escapeHtml(v.channel)), escapeHtml(v.date), breakLongRuns(escapeHtml(v.categoryLabel))]),
            })
          )
          .join("") +
        "</div>"
    );
  }
  parts.push(trimNote(videos.removed));
  const html = emailDocument({
    tab: "youtube",
    title: "IT 유튜브",
    date: ymd(r.startedAt),
    meta: metaLine([
      `보고 ${strong(escapeHtml(kstShort(r.startedAt)))}`,
      `새 영상 ${strong(String(c.youtube))}`,
      r.seedsOnly.length ? `추천 채널 신규 업로드 ${strong(String(r.seedsOnly.length))}` : null,
    ]),
    css: ROW_CSS,
    body: parts.join(""),
    footnote:
      `${coverageText(r, "youtube")}직전 보고 이후 새 항목만 싣습니다. ` +
      "유튜브 요약은 제목·설명·검색 결과 기준이며 영상을 시청한 것은 아닙니다. 핵심 요약과 모델별 상태는 같은 회차의 뉴스 메일에 있습니다.",
  });
  return { html, removed: videos.removed };
}

/**
 * 보고서 메일 한 통. 순수 함수 — 발송하지 않는다. MAIL_MAX_BYTES 를 넘을 때만, 그 아래가 될 때까지만 단계별로 줄인다.
 * 끝까지 줄여도 넘으면 마지막 단계 모양을 그대로 돌려준다(보내지 않는 것보다 낫다 — 부르는 쪽이 로그로 알린다).
 */
export function buildReportMail(r: DailyReportJson, kind: DailyReportMailKind, opts: ReportMailOptions = {}): ReportMail {
  const build = (level: TrimLevel) => {
    const m = kind === "news" ? newsMailHtml(r, level, opts) : youtubeMailHtml(r, level);
    return { ...m, bytes: Buffer.byteLength(m.html, "utf8") };
  };
  const full = build(TRIM_LEVELS[0]);
  let cur = full;
  let step = 0;
  while (cur.bytes > MAIL_MAX_BYTES && step < TRIM_LEVELS.length - 1) cur = build(TRIM_LEVELS[++step]);
  return {
    kind,
    subject: reportSubject(r, kind),
    html: cur.html,
    bytes: cur.bytes,
    trim: cur.removed.length ? { step, fromBytes: full.bytes, removed: cur.removed } : null,
  };
}

/** 문자(iMessage) 본문: 핵심 요약 + 모델별 상태 + 대시보드 링크. 순수 함수. */
export function buildReportSmsText(r: DailyReportJson, dashboardUrl = reportDashboardUrl()): string {
  const c = newItemCount(r);
  const lines = [`🗞️ IT 보고서 ${kstShort(r.startedAt)} — 뉴스 ${c.news}·영상 ${c.youtube}`];
  if (!r.ok) lines.push("⚠️ 세 모델이 모두 건너뛰어 보고서를 만들지 못했습니다.");
  else if (r.highlights.length) for (const h of r.highlights.slice(0, 4)) lines.push(`• ${h.slice(0, 120)}`);
  else lines.push("직전 보고 이후 새 항목이 없습니다.");
  const icon: Record<DailyReportModelOutcome, string> = { success: "✓", "skipped-limit": "한도", "skipped-error": "오류" };
  lines.push(`모델: ${r.models.map((m) => `${compactModelLabel(m.label)} ${icon[m.outcome]}`).join(" · ")}`);
  lines.push(dashboardUrl);
  return lines.join("\n");
}
