/**
 * 뉴스 발행 시각을 **코드가** 기사 원문 페이지의 메타 정보에서 확인한다(2026-12-13 주간 개선).
 *
 * 왜 필요한가
 * - Gemini(agy 1.5.30 헤드리스)에는 페이지를 여는 도구가 없다(실측: 정의된 도구에 `read_url_content` 없음, 11-22 이후 열람 0회).
 *   검색 요약에는 날짜만 있는 경우가 많아 Gemini 뉴스의 34.5%(웹 뉴스만 49%)가 시각 없이 날짜만 왔다(12-07~13).
 * - 날짜만 있는 기사는 보수적 규칙(src/util/recency.ts)으로 '오늘 날짜'만 통과한다. 그래서 17:00 회차엔 '시각 미확인'이 6~20건
 *   실리고(모델이 '오늘'로 잘못 적은 묵은 기사도 그대로 통과), 09:00 회차엔 어제 날짜로 적힌 기사가 구간(어제 09:00~) 안이어도 빠졌다.
 *
 * 하는 일: 시각 없이 날짜만 온 기사(어제·오늘 날짜)만 원문을 한 번 열어 `article:published_time`·JSON-LD `datePublished` 같은
 * **기계가 읽는 발행 시각**을 꺼낸다. 찾으면 그 시각을 publishedAt 으로 쓰고(이후 구간 판정은 시각으로), 못 찾으면 그대로 둔다.
 *
 * 원칙(팝업·전시 날짜 확인과 같다 — src/events/date-verify.ts)
 * - robots.txt 를 지키고 정직한 User-Agent 를 쓴다. 차단(403·챌린지)·robots 금지·시간 초과는 **그대로 둔다(fail-open)**.
 * - 본문은 시각만 뽑고 버린다(모델에 넘기지 않는다).
 * - 시각이 들어 있는 값만 쓴다. 시간대가 없는 값은 한국어 페이지(lang=ko 또는 .kr 도메인)일 때만 한국시간으로 본다.
 */
import { createPoliteFetcher, fetchPagesPolitely, type FetchOutcome } from "../events/date-verify.ts";
import type { NewsItem } from "../../shared/types.ts";
import { localDate } from "../util/date.ts";
import { log } from "../util/log.ts";
import { parseDateOnly, toLocalIso, type RecencyWindow } from "../util/recency.ts";

export interface PageTime {
  at: Date;
  /** 어디서 읽었나(로그·검증용). */
  via: string;
}

/** JSON-LD 에서 발행 시각을 믿을 만한 노드 종류. WebPage·WebSite·Organization·ItemList 는 사이트·목록 시각이라 쓰지 않는다. */
const ARTICLE_TYPES = new Set([
  "article",
  "newsarticle",
  "reportagenews",
  "analysisnewsarticle",
  "opinionnewsarticle",
  "backgroundnewsarticle",
  "reviewnewsarticle",
  "askpublicnewsarticle",
  "blogposting",
  "socialmediaposting",
  "techarticle",
  "scholarlyarticle",
  "report",
  "pressrelease",
]);

/** 메타 태그 이름(property·name·itemprop) — 앞에 있을수록 우선. */
const META_KEYS = [
  "article:published_time",
  "og:article:published_time",
  "article:published",
  "datepublished",
  "og:published_time",
  "published_time",
  "parsely-pub-date",
  "sailthru.date",
  "pubdate",
  "publishdate",
  "publish-date",
  "publish_date",
  "dc.date.issued",
  "dcterms.issued",
  "article.published",
  "cxenseparse:recs:publishtime",
];

const MIN_YEAR = 2000;

/**
 * 시각 문자열 → Date. 시각(시:분)이 없으면 null. 시간대가 없으면 assumeKst 일 때만 한국시간으로 읽는다.
 * 허용: ISO(Z·±hh:mm·±hhmm·±hh), "YYYY-MM-DD HH:mm(:ss)", "YYYY.MM.DD HH:mm", RFC 2822("Fri, 12 Dec 2026 10:00:00 GMT").
 */
export function parsePageTimestamp(raw: string, assumeKst: boolean): Date | null {
  // ddaily.co.kr: `2026-12-07 [14:49:33]` — 대괄호는 걷어 낸다.
  const s = raw.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  const m =
    /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})\.?[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*(Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?)?$/i.exec(s);
  if (m) {
    const [, y, mo, d, hh, mi, ss, tzRaw] = m;
    const p2 = (v: string) => v.padStart(2, "0");
    const base = `${y}-${p2(mo)}-${p2(d)}T${p2(hh)}:${mi}:${ss ?? "00"}`;
    let tz: string | null = null;
    if (tzRaw) {
      const t = tzRaw.toUpperCase();
      if (t === "Z" || t === "UTC" || t === "GMT") tz = "Z";
      else {
        const sign = t[0];
        const digits = t.slice(1).replace(":", "");
        tz = `${sign}${digits.slice(0, 2)}:${(digits.slice(2) || "00").padEnd(2, "0")}`;
      }
    } else if (assumeKst) tz = "+09:00";
    if (!tz) return null;
    const at = new Date(base + tz);
    return valid(at);
  }
  // RFC 2822 등 — 시간대 표시와 시각이 모두 있어야 한다.
  if (/\d{1,2}:\d{2}/.test(s) && /(GMT|UTC|[+-]\d{4}|\b[ECMP][SD]T\b)/i.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? valid(new Date(t)) : null;
  }
  return null;
}

function valid(d: Date): Date | null {
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() < MIN_YEAR ? null : d;
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? (m[2] ?? m[3] ?? m[4] ?? "").trim() : null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function typesOf(node: Record<string, unknown>): string[] {
  const t = node["@type"];
  return (Array.isArray(t) ? t : [t]).filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase());
}

/** JSON-LD 노드를 모두 펼친다(@graph·배열·mainEntity 포함). */
function* ldNodes(v: unknown, depth = 0): Generator<Record<string, unknown>> {
  if (depth > 6 || !v || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v) yield* ldNodes(x, depth + 1);
    return;
  }
  const o = v as Record<string, unknown>;
  yield o;
  if (o["@graph"]) yield* ldNodes(o["@graph"], depth + 1);
  if (o.mainEntity && typeof o.mainEntity === "object") yield* ldNodes(o.mainEntity, depth + 1);
  if (o.mainEntityOfPage && typeof o.mainEntityOfPage === "object") yield* ldNodes(o.mainEntityOfPage, depth + 1);
}

/** 페이지가 한국어 페이지인가(시간대 없는 값을 한국시간으로 읽어도 되는가). */
export function isKoreanPage(html: string, pageUrl?: string | null): boolean {
  const lang = /<html\b[^>]*\slang\s*=\s*["']?([a-z-]+)/i.exec(html)?.[1]?.toLowerCase() ?? "";
  if (lang.startsWith("ko")) return true;
  try {
    return !!pageUrl && /\.kr$/i.test(new URL(pageUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * 원문 HTML → 발행 시각. 우선순위: JSON-LD 기사 노드 `datePublished` → 메타 태그(위 META_KEYS 순) →
 * `<time itemprop="datePublished" datetime>`. 찾지 못하면 null.
 */
export function extractPublishedAt(html: string, pageUrl?: string | null): PageTime | null {
  const head = html.length > 1_500_000 ? html.slice(0, 1_500_000) : html;
  const assumeKst = isKoreanPage(head, pageUrl);

  // 1) JSON-LD
  const ldRe = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  for (let m = ldRe.exec(head); m; m = ldRe.exec(head)) {
    let data: unknown;
    try {
      data = JSON.parse(m[1].trim().replace(/^<!--|-->$/g, ""));
    } catch {
      continue;
    }
    for (const node of ldNodes(data)) {
      if (!typesOf(node).some((t) => ARTICLE_TYPES.has(t))) continue;
      const v = node.datePublished;
      if (typeof v !== "string") continue;
      const at = parsePageTimestamp(v, assumeKst);
      if (at) return { at, via: "json-ld" };
    }
  }

  // 2) 메타 태그
  const metas = new Map<string, string>();
  const metaRe = /<meta\b[^>]*>/gi;
  for (let m = metaRe.exec(head); m; m = metaRe.exec(head)) {
    const tag = m[0];
    const key = (attr(tag, "property") ?? attr(tag, "name") ?? attr(tag, "itemprop") ?? "").toLowerCase();
    const content = attr(tag, "content");
    if (key && content && !metas.has(key)) metas.set(key, decodeEntities(content));
  }
  for (const k of META_KEYS) {
    const v = metas.get(k);
    if (!v) continue;
    const at = parsePageTimestamp(v, assumeKst);
    if (at) return { at, via: `meta:${k}` };
  }

  // 3) GitHub 릴리스 페이지: 메타가 없고 머리의 첫 `<relative-time datetime>` 이 릴리스 시각이다(rust-v0.175.0 = API publishedAt 과 같음).
  if (pageUrl && /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/tag\//.test(pageUrl)) {
    const rel = /<relative-time\b[^>]*\sdatetime\s*=\s*["']([^"']+)["']/i.exec(head)?.[1];
    const at = rel ? parsePageTimestamp(rel, false) : null;
    if (at) return { at, via: "github-release" };
  }

  // 4) <time itemprop="datePublished" datetime="…">
  const timeRe = /<time\b[^>]*>/gi;
  for (let m = timeRe.exec(head); m; m = timeRe.exec(head)) {
    const tag = m[0];
    if (!/itemprop\s*=\s*["']?datePublished/i.test(tag) && !/\spubdate\b/i.test(tag)) continue;
    const v = attr(tag, "datetime");
    const at = v ? parsePageTimestamp(v, assumeKst) : null;
    if (at) return { at, via: "time" };
  }
  return null;
}

// ───────────────────────── 기사 목록에 적용 ─────────────────────────

/** 원문을 열어 볼 기사인가: 시각 없이 날짜만 있고, 그 날짜가 구간 시작일(어제)~끝 날짜(오늘)인 기사. */
export function needsPageTime(item: Pick<NewsItem, "publishedAt" | "date" | "link">, window: RecencyWindow): boolean {
  if (item.publishedAt || !item.link || !isArticleLikeUrl(item.link)) return false;
  const day = parseDateOnly(item.date);
  if (!day) return false;
  const first = parseDateOnly(localDate(window.start))!;
  const last = parseDateOnly(localDate(window.end))!;
  return day.getTime() >= first.getTime() && day.getTime() <= last.getTime();
}

const FUTURE_SLACK_MS = 15 * 60_000;

/**
 * 시각이 아니라 날짜를 자정으로 채운 값인가: UTC 자정 정각(초·밀리초까지 0). 예: anthropic.com `2026-12-10T00:00:00.000Z`
 * (실제 게시는 12-11 KST). 한국시간 자정(+09:00 00:00)은 엠바고 기사가 실제로 그 시각에 나가므로 시각으로 쓴다.
 */
export function isMidnightPlaceholder(at: Date): boolean {
  return at.getUTCHours() === 0 && at.getUTCMinutes() === 0 && at.getUTCSeconds() === 0 && at.getUTCMilliseconds() === 0;
}

/** 사이트 첫 화면·빈 경로는 기사 페이지가 아니다(그 페이지의 JSON-LD 시각은 다른 기사의 것일 수 있다 — 12-07 macrumors.com/). */
export function isArticleLikeUrl(link: string): boolean {
  try {
    const u = new URL(link);
    return u.pathname.replace(/\/+$/, "") !== "" || u.search.length > 1;
  } catch {
    return false;
  }
}

export interface PageTimeSummary {
  /** 원문을 열어 볼 대상 기사 수. */
  candidates: number;
  /** 원문 시각을 찾아 publishedAt 을 채운 수. */
  resolved: number;
  /** 원문을 읽었지만 기계가 읽는 시각이 없던 수. */
  noTime: number;
  /** 열지 못한 수(robots·http·network·budget 등) — 이유별. */
  failed: Record<string, number>;
  /** 원문 시각을 찾았지만 믿지 않은 수(실행 시각보다 미래·UTC 자정 자리표시). */
  rejected: number;
  /** 채운 시각이 조사 구간 밖이라 이후 판정에서 빠질 수(모델이 오늘 날짜로 적었지만 실제로는 지난 기사). */
  stale: number;
}

export interface PageTimeOptions {
  fetchPage?: (link: string) => Promise<FetchOutcome>;
  /** 전체 상한(ms). 넘으면 남은 기사는 그대로 둔다. 기본 45초. */
  budgetMs?: number;
  now?: () => number;
}

/** 테스트 전용: 기본 가져오기를 갈아끼운다(curateNews 배선 테스트가 네트워크 없이 돌게). 되돌리는 함수를 돌려준다. */
let fetchOverride: ((link: string) => Promise<FetchOutcome>) | null = null;
export function __setPageTimeFetchForTest(fn: ((link: string) => Promise<FetchOutcome>) | null): () => void {
  const prev = fetchOverride;
  fetchOverride = fn;
  return () => {
    fetchOverride = prev;
  };
}

/**
 * 날짜만 있는 기사(어제·오늘)의 발행 시각을 원문에서 채운다. 입력은 바꾸지 않고 새 배열을 돌려준다.
 * 시각을 채운 기사는 publishedAt·date 가 원문 값으로 바뀌고, 이후 구간 판정(checkRecency)은 시각으로 한다.
 */
export async function fillPublishTimes(
  items: NewsItem[],
  window: RecencyWindow,
  opts: PageTimeOptions = {}
): Promise<{ items: NewsItem[]; summary: PageTimeSummary }> {
  const summary: PageTimeSummary = { candidates: 0, resolved: 0, noTime: 0, failed: {}, rejected: 0, stale: 0 };
  const targets = items.filter((x) => needsPageTime(x, window));
  summary.candidates = targets.length;
  if (!targets.length) return { items, summary };

  const now = opts.now ?? Date.now;
  const fetchPage = opts.fetchPage ?? fetchOverride ?? createPoliteFetcher(fetch, { format: "html", purpose: "news time check" });
  const pages = await fetchPagesPolitely(
    targets.map((x) => x.link!),
    { fetchPage, budgetMs: opts.budgetMs ?? 45_000, hostConcurrency: 6, perHostGapMs: 500, perHostMax: 10, now }
  );

  const out = items.map((it) => {
    if (!targets.includes(it)) return it;
    const page = pages.get(it.link!);
    if (!page || !page.ok) {
      const why = page ? page.reason : "skipped";
      summary.failed[why] = (summary.failed[why] ?? 0) + 1;
      return it;
    }
    const found = extractPublishedAt(page.text, it.link);
    if (!found) {
      summary.noTime++;
      return it;
    }
    // 실행 시각보다 미래(사이트가 시간대를 잘못 적음 — 12-11 mettisglobal)거나 날짜를 자정으로 채운 값은 쓰지 않는다.
    // 날짜와 많이 어긋나는 값은 그대로 쓴다: 지난주 표본에서 그런 경우는 모두 모델이 묵은 기사를 오늘 날짜로 적은 것이었다
    // (aitimes.kr 2025-11-08 기사·notebookcheck 4일 전·gizmochina 11일 전).
    if (found.at.getTime() > now() + FUTURE_SLACK_MS || isMidnightPlaceholder(found.at)) {
      summary.rejected++;
      return it;
    }
    summary.resolved++;
    if (found.at.getTime() < window.start.getTime()) summary.stale++;
    return { ...it, publishedAt: toLocalIso(found.at), date: localDate(found.at) };
  });
  return { items: out, summary };
}

export function logPageTimeSummary(label: string, s: PageTimeSummary): void {
  if (!s.candidates) return;
  const failed = Object.entries(s.failed)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  const failedCount = Object.values(s.failed).reduce((a, b) => a + b, 0);
  log.info(
    `${label}: 날짜만 있는 기사 ${s.candidates}건 원문 발행 시각 확인 — 채움 ${s.resolved}(그중 구간 밖 ${s.stale}), 시각 없음 ${s.noTime}` +
      `${s.rejected ? `, 불신 ${s.rejected}` : ""}${failedCount ? `, 못 엶 ${failedCount} (${failed})` : ""}`
  );
}
