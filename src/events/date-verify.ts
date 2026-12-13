/**
 * 팝업·전시·축제 날짜를 **코드가** 원문 페이지에서 다시 확인한다(2026-12-07 모델 검토 권고 3).
 *
 * 왜 코드인가: 예전에는 큐레이션 프롬프트가 모델에게 "Bash 로 insane-engine 을 돌려 날짜를 확인하라"고 시켰다. 그런데
 * 공용 모델인 Codex 경로는 셸 명령을 금지하므로(codex-query.ts 프롬프트 규칙) 그 지시가 한 번도 실행되지 않았다
 * (검토 기간 8회 중 명령 0회). 지시가 모델마다 다르게 먹히는 대신, 수집이 끝난 뒤 이 모듈이 모델과 무관하게 같은 규칙으로 본다.
 *
 * 원칙
 * - **robots.txt 를 지킨다.** 우회(브라우저 위장·차단 회피)는 하지 않는다. robots.txt 를 못 읽으면(403·5xx·네트워크) 그 사이트는
 *   통째로 건너뛴다(404·410 은 '규칙 없음'으로 본다 — RFC 9309). 정직한 User-Agent 를 쓰고, 사이트마다 한 번에 한 요청씩
 *   간격을 두고 보낸다. 가져온 본문은 이 코드가 날짜만 뽑고 버린다(모델에 넘기지 않는다).
 * - **확인 못 한 항목은 그대로 둔다(fail-open).** 지금 화면 동작(LLM 날짜 + 서버 종료 필터)을 해치지 않는다.
 * - 고치는 것은 **근거가 분명할 때만**: 행사 이름 바로 뒤(같은 표 칸·줄)에 나온 기간이 하나로 모일 때. 그 기간으로 날짜를 바꾸고,
 *   종료됐으면 호출부의 종료 필터가 뺀다.
 */
import { log } from "../util/log.ts";
import type { EventDateCheck } from "../../shared/types.ts";

export type DateCheckStatus = EventDateCheck;

export interface DatedEvent {
  /** 행사 이름(팝업·축제 name, 전시 title). */
  name: string;
  link: string | null;
  startDate: string | null;
  endDate: string | null;
}

export interface DateCheckResult {
  status: DateCheckStatus;
  /** corrected 일 때 새 날짜. */
  startDate?: string;
  endDate?: string;
  /** 로그·보고용 짧은 사유. */
  reason: string;
}

// ───────────────────────── 날짜 범위 추출 ─────────────────────────

export interface FoundRange {
  start: string;
  end: string;
  /** 원문에 연도가 적혀 있었는지(없으면 오늘 기준으로 추정한 연도). */
  yearKnown: boolean;
  /** 본문에서의 위치(범위 시작 글자). */
  index: number;
  /** 범위 끝 토큰이 끝나는 위치. */
  endIndex: number;
}

type Tok =
  | { kind: "full" | "y2"; y: number; m: number; d: number; index: number; end: number }
  | { kind: "md"; m: number; d: number; index: number; end: number }
  | { kind: "d"; d: number; index: number; end: number };

/**
 * 날짜 토큰. 순서가 중요하다(같은 위치에서 앞의 것이 먼저 맞는다).
 * 실측 표기(네이버 블로그 2026-12): "12.1~12.7", "12월 1일~7일", "11.21~27.1.24", "2026.12.01~2026.12.07", "2026. 12. 1."
 */
const TOKEN_RE = new RegExp(
  [
    String.raw`(?<!\d)(20\d{2})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})(?!\d)\s*일?`, // 1-3 full
    String.raw`(?<![\d.])(\d{2})\.(\d{1,2})\.(\d{1,2})(?![\d])`, // 4-6 y2 (27.1.24)
    String.raw`(?<![\d.])(\d{1,2})\s*(?:[./]|월\s*)\s*(\d{1,2})(?![\d])\s*일?`, // 7-8 md
    String.raw`(?<![\d.])(\d{1,2})\s*일`, // 9 d
  ].join("|"),
  "g"
);

/**
 * 두 토큰 사이가 '기간 구분'인지: (요일) · 마침표 · 물결/줄표 · "부터".
 * "2026년 12월 5일(토)부터 12월 27일(일)까지" — 실측(SMG 스토어 블로그 2026-12). 이 표기를 못 읽던 첫 구현은
 * 같은 글의 "사전예약 오픈 | 12/5~12/6" 을 행사 기간으로 잘못 잡았다.
 */
const RANGE_GAP_RE =
  /^\s*\.?\s*(?:\(\s*[월화수목금토일](?:요일)?\s*\)|[월화수목금토일]요일)?\s*\.?\s*(?:[~∼〜～\-–—]|부터)\s*$/;

/** 행사 기간이 아닌 기간(예약·응모·발표 등)의 문맥. 이름과 기간 사이, 또는 기간 바로 뒤에 있으면 그 기간은 쓰지 않는다. */
const NON_EVENT_CONTEXT = /예약|응모|추첨|당첨|발표|참여\s*기간|이벤트\s*기간|티켓\s*오픈|얼리버드|판매\s*기간|접수/;

function tokens(text: string): Tok[] {
  const out: Tok[] = [];
  TOKEN_RE.lastIndex = 0;
  for (let m = TOKEN_RE.exec(text); m; m = TOKEN_RE.exec(text)) {
    const index = m.index;
    const end = index + m[0].length;
    if (m[1]) out.push({ kind: "full", y: +m[1], m: +m[2], d: +m[3], index, end });
    else if (m[4]) out.push({ kind: "y2", y: 2000 + +m[4], m: +m[5], d: +m[6], index, end });
    else if (m[7]) out.push({ kind: "md", m: +m[7], d: +m[8], index, end });
    else if (m[9]) out.push({ kind: "d", d: +m[9], index, end });
  }
  return out;
}

function iso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null; // 2월 30일 같은 값
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const DAY_MS = 86_400_000;

function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);
}

/** 연도가 없는 시작일: 오늘과 가장 가까운 연도. */
function guessYear(m: number, d: number, today: string): number {
  const ty = Number(today.slice(0, 4));
  let best = ty;
  let bestGap = Infinity;
  for (const y of [ty - 1, ty, ty + 1]) {
    const s = iso(y, m, d);
    if (!s) continue;
    const gap = Math.abs(dayDiff(today, s));
    if (gap < bestGap) {
      best = y;
      bestGap = gap;
    }
  }
  return best;
}

/** 본문에 나온 모든 날짜(한 점 포함)의 월-일("MM-DD"). 일(day)만 있는 표기는 뺀다. */
export function mentionedMonthDays(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of tokens(text)) {
    if (t.kind === "d") continue;
    out.add(`${String(t.m).padStart(2, "0")}-${String(t.d).padStart(2, "0")}`);
  }
  return out;
}

/** 본문에서 'A ~ B' 꼴 기간을 모두 뽑는다. 한 날짜만 있는 표기(게시 시각 등)는 쓰지 않는다. */
export function findDateRanges(text: string, today: string): FoundRange[] {
  const toks = tokens(text);
  const out: FoundRange[] = [];
  for (let i = 0; i + 1 < toks.length; i++) {
    const a = toks[i];
    const b = toks[i + 1];
    if (a.kind === "d") continue;
    if (!RANGE_GAP_RE.test(text.slice(a.end, b.index))) continue;
    const am = a.m;
    const ad = a.d;
    const bm = b.kind === "d" ? am : b.m;
    const bd = b.d;
    let ay: number;
    let by: number;
    let yearKnown = true;
    if (a.kind === "full" || a.kind === "y2") {
      ay = a.y;
      by = b.kind === "full" || b.kind === "y2" ? b.y : bm * 100 + bd < am * 100 + ad ? ay + 1 : ay;
    } else if (b.kind === "full" || b.kind === "y2") {
      by = b.y;
      ay = am * 100 + ad > bm * 100 + bd ? by - 1 : by;
    } else {
      yearKnown = false;
      ay = guessYear(am, ad, today);
      by = bm * 100 + bd < am * 100 + ad ? ay + 1 : ay;
    }
    const start = iso(ay, am, ad);
    const end = iso(by, bm, bd);
    if (!start || !end) continue;
    const span = dayDiff(start, end);
    if (span < 0 || span > 400) continue;
    out.push({ start, end, yearKnown, index: a.index, endIndex: b.end });
    i++; // 끝 토큰은 다음 범위의 시작이 될 수 없다
  }
  return out;
}

// ───────────────────────── 이름 앵커 ─────────────────────────

/** 행사 이름에서 빼는 일반어(이 말로는 행사를 특정할 수 없다). */
const GENERIC_WORD =
  /^(?:팝업스토어|팝업|스토어|popup|pop-up|store|공식|기념|단독|한정|오픈|행사|이벤트|전시|전시회|특별전|기획전|박람회|페어|fair|expo|엑스포|축제|페스티벌|festival|in|인|x|the|and|with|서울|성수|성수동|홍대|여의도|강남|잠실|판교|코엑스|킨텍스|세텍|정규|\d+집|\d+주년|제?\d+회|\d+)$/i;

/** 이름에서 본문을 찾을 앵커 낱말(앞에서부터, 일반어 제외, 두 글자 이상). */
export function nameAnchors(name: string): string[] {
  return name
    .split(/[\s·:,_/()[\]'"‘’“”|×&<>「」『』《》!?]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !GENERIC_WORD.test(t));
}

function sameDay(a: FoundRange, start: string | null, end: string | null): boolean {
  if (!start || !end) return false;
  if (a.yearKnown) return a.start === start && a.end === end;
  return a.start.slice(5) === start.slice(5) && a.end.slice(5) === end.slice(5);
}

/** 이름 바로 뒤로 이만큼 안에서 처음 나온 기간만 '그 행사의 기간'으로 본다(표의 같은 행·같은 줄). */
export const IMMEDIATE_WINDOW = 80;
/** 이름 낱말이 둘 이상이면 두 번째 낱말이 첫 낱말 뒤 이 거리 안에 있어야 그 자리를 교정 근거로 쓴다. */
export const PAIR_WINDOW = 40;

/** 교정 근거가 되는 이름 위치(이름 끝 글자 위치들). 첫 낱말 + (있으면) 두 번째 낱말이 가까이 붙은 자리만. */
function anchorEnds(lower: string, anchors: string[]): number[] {
  const [first, second] = anchors.map((a) => a.toLowerCase());
  const out: number[] = [];
  for (let at = lower.indexOf(first); at >= 0; at = lower.indexOf(first, at + first.length)) {
    let end = at + first.length;
    if (second) {
      const j = lower.indexOf(second, end);
      if (j < 0 || j - end > PAIR_WINDOW) continue;
      end = j + second.length;
    }
    out.push(end);
  }
  return out;
}

/**
 * 본문 텍스트로 한 행사의 날짜를 판정한다(네트워크 없음 — 테스트 대상의 핵심).
 * - confirmed: 주장한 기간이 본문에 그대로 있다.
 * - corrected: 주장한 기간은 없고, 이름 바로 뒤의 기간이 하나로 모인다 → 그 기간.
 * - unverified: 이름이 없거나, 기간이 없거나, 이름 뒤 기간이 여럿으로 갈린다.
 *
 * 교정은 **틀리면 진행 중인 행사를 지운다**(종료 필터). 그래서 아래 경우는 고치지 않고 미확인으로 둔다:
 * 주장한 종료일(월-일)이 본문 어딘가에 나온다(모델이 이 글에서 읽었을 가능성 — 표기만 못 읽은 것),
 * 이름과 기간 사이나 기간 바로 뒤가 예약·응모 문맥이다.
 */
export function checkDatesInText(ev: DatedEvent, text: string, today: string): DateCheckResult {
  const body = text.replace(/[​-‍﻿]/g, "");
  const ranges = findDateRanges(body, today);
  if (ranges.some((r) => sameDay(r, ev.startDate, ev.endDate))) return { status: "confirmed", reason: "본문에 같은 기간" };

  const anchors = nameAnchors(ev.name);
  const lower = body.toLowerCase();
  if (!anchors.length) return { status: "unverified", reason: "이름에 찾을 낱말 없음" };
  const ends = anchorEnds(lower, anchors);
  if (!ends.length) return { status: "unverified", reason: "본문에 행사 이름 없음" };
  if (!ranges.length) return { status: "unverified", reason: "본문에 기간 표기 없음" };

  if (ev.endDate && mentionedMonthDays(body).has(ev.endDate.slice(5))) {
    return { status: "unverified", reason: "주장한 종료일이 본문에 있음(기간 표기 불명확)" };
  }

  const immediate = new Map<string, FoundRange>();
  let skippedNonEvent = false;
  for (const after of ends) {
    const next = ranges.find((r) => r.index >= after);
    if (!next || next.index - after > IMMEDIATE_WINDOW) continue;
    const between = body.slice(after, next.index);
    const tail = body.slice(next.endIndex, next.endIndex + 15);
    if (NON_EVENT_CONTEXT.test(between) || NON_EVENT_CONTEXT.test(tail)) {
      skippedNonEvent = true;
      continue;
    }
    immediate.set(`${next.start}~${next.end}`, next);
  }
  if (immediate.size === 0) {
    return { status: "unverified", reason: skippedNonEvent ? "이름 뒤 기간이 예약·응모 기간" : "이름 바로 뒤에 기간 없음" };
  }
  if (immediate.size > 1) return { status: "unverified", reason: `이름 뒤 기간이 갈림(${[...immediate.keys()].join(", ")})` };
  const found = [...immediate.values()][0];
  return {
    status: "corrected",
    startDate: found.start,
    endDate: found.end,
    reason: `원문 기간 ${found.start}~${found.end} (주장 ${ev.startDate ?? "?"}~${ev.endDate ?? "?"})`,
  };
}

// ───────────────────────── robots.txt ─────────────────────────

/** robots.txt 에서 우리를 가리키는 이름(product token). */
export const ROBOTS_AGENT = "daily-price-dashboard";
export const USER_AGENT = `${ROBOTS_AGENT}/1.0 (events date check; personal dashboard)`;
/** 용도별 정직한 User-Agent(로봇 이름은 같다 — robots.txt 규칙은 ROBOTS_AGENT 로 찾는다). */
export function politeUserAgent(purpose = "events date check"): string {
  return `${ROBOTS_AGENT}/1.0 (${purpose}; personal dashboard)`;
}

interface RobotsRule {
  allow: boolean;
  path: string;
}

/** robots.txt → 우리에게 적용할 규칙(우리 이름 그룹이 있으면 그것, 없으면 * 그룹). */
export function robotsRulesFor(robotsText: string, agent = ROBOTS_AGENT): RobotsRule[] {
  const groups: { agents: string[]; rules: RobotsRule[] }[] = [];
  let cur: { agents: string[]; rules: RobotsRule[] } | null = null;
  let lastWasAgent = false;
  for (const raw of robotsText.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === "allow" || key === "disallow") {
      if (value) cur.rules.push({ allow: key === "allow", path: value });
    }
  }
  const me = agent.toLowerCase();
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && me.includes(a)));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  return chosen.flatMap((g) => g.rules);
}

function ruleMatches(rulePath: string, target: string): boolean {
  const anchored = rulePath.endsWith("$");
  const body = anchored ? rulePath.slice(0, -1) : rulePath;
  const re = new RegExp(
    "^" + body.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + (anchored ? "$" : "")
  );
  return re.test(target);
}

/** 가장 긴 규칙이 이긴다(같으면 허용). 규칙이 없으면 허용. */
export function robotsAllows(rules: RobotsRule[], pathWithQuery: string): boolean {
  let best: RobotsRule | null = null;
  for (const r of rules) {
    if (!ruleMatches(r.path, pathWithQuery)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return best ? best.allow : true;
}

// ───────────────────────── 가져오기 ─────────────────────────

/** 네이버 블로그 PC 주소는 빈 iframe 껍데기라 본문이 있는 모바일 주소로 바꾼다. */
export function fetchableUrl(link: string): string {
  try {
    const u = new URL(link);
    if (u.hostname === "blog.naver.com") {
      const parts = u.pathname.split("/").filter(Boolean);
      const blogId = u.searchParams.get("blogId") ?? parts[0];
      const logNo = u.searchParams.get("logNo") ?? parts[1];
      if (blogId && logNo && /^\d+$/.test(logNo)) {
        return `https://m.blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${logNo}`;
      }
    }
    return u.toString();
  } catch {
    return link;
  }
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|td|th|h\d)>/gi, " \n ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/[​-‍﻿]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export type FetchOutcome = { ok: true; text: string } | { ok: false; reason: "robots" | "http" | "network" | "type" };

const MAX_BODY_BYTES = 3 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

function decodeBody(buf: Buffer, contentType: string): string {
  const head = buf.subarray(0, 2048).toString("latin1");
  const charset =
    /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset.toLowerCase()).decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

export interface PoliteFetcherOptions {
  /** text(기본): 태그를 걷어 낸 본문 · html: 원문 HTML 그대로(메타 태그·JSON-LD 를 읽을 때). */
  format?: "text" | "html";
  /** User-Agent 의 용도 표기(기본 "events date check"). */
  purpose?: string;
}

/** robots.txt 를 지키는 가져오기. 출처(origin)별 robots 는 한 번만 읽는다. */
export function createPoliteFetcher(fetchImpl: typeof fetch = fetch, opts: PoliteFetcherOptions = {}) {
  const ua = politeUserAgent(opts.purpose);
  const format = opts.format ?? "text";
  const robots = new Map<string, Promise<RobotsRule[] | null>>();
  const rulesFor = (origin: string): Promise<RobotsRule[] | null> => {
    let p = robots.get(origin);
    if (!p) {
      p = (async () => {
        try {
          const r = await fetchImpl(`${origin}/robots.txt`, {
            headers: { "User-Agent": ua },
            redirect: "follow",
            signal: AbortSignal.timeout(6_000),
          });
          if (r.status === 404 || r.status === 410) return [];
          if (!r.ok) return null; // 403·5xx 등 — 규칙을 모르면 들어가지 않는다
          return robotsRulesFor(await r.text());
        } catch {
          return null;
        }
      })();
      robots.set(origin, p);
    }
    return p;
  };

  return async function politeFetch(link: string): Promise<FetchOutcome> {
    let url = fetchableUrl(link);
    for (let hop = 0; hop < 4; hop++) {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        return { ok: false, reason: "network" };
      }
      if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, reason: "network" };
      const rules = await rulesFor(u.origin);
      if (!rules || !robotsAllows(rules, `${u.pathname}${u.search}`)) return { ok: false, reason: "robots" };
      let res: Response;
      try {
        res = await fetchImpl(url, {
          headers: { "User-Agent": ua, Accept: "text/html,application/xhtml+xml" },
          redirect: "manual", // 옮겨 간 곳의 robots 도 확인하려고 직접 따라간다
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch {
        return { ok: false, reason: "network" };
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        url = new URL(res.headers.get("location")!, url).toString();
        continue;
      }
      if (!res.ok) return { ok: false, reason: "http" };
      const type = res.headers.get("content-type") ?? "";
      if (type && !/html|text/i.test(type)) return { ok: false, reason: "type" };
      const buf = Buffer.from(await res.arrayBuffer());
      const body = decodeBody(buf.subarray(0, MAX_BODY_BYTES), type);
      return { ok: true, text: format === "html" ? body : htmlToText(body) };
    }
    return { ok: false, reason: "http" };
  };
}

// ───────────────────────── 전체 실행 ─────────────────────────

/** 테스트 전용: 기본 가져오기를 갈아끼운다(curate() 배선 테스트가 네트워크 없이 돌게). 되돌리는 함수를 돌려준다. */
let fetchOverride: ((link: string) => Promise<FetchOutcome>) | null = null;
export function __setDateVerifyFetchForTest(fn: ((link: string) => Promise<FetchOutcome>) | null): () => void {
  const prev = fetchOverride;
  fetchOverride = fn;
  return () => {
    fetchOverride = prev;
  };
}

export interface VerifyOptions {
  fetchPage?: (link: string) => Promise<FetchOutcome>;
  /** 동시에 여는 사이트 수. 같은 사이트는 한 번에 한 요청. */
  hostConcurrency?: number;
  /** 같은 사이트 요청 사이 간격(ms). */
  perHostGapMs?: number;
  /** 사이트당 최대 요청 수. */
  perHostMax?: number;
  /** 전체 상한(ms). 넘으면 남은 항목은 unverified. */
  budgetMs?: number;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type PageOutcome = FetchOutcome | { ok: false; reason: "budget" | "host-cap" };

export interface PacedFetchOptions {
  fetchPage: (link: string) => Promise<FetchOutcome>;
  /** 동시에 여는 사이트 수. 같은 사이트는 한 번에 한 요청. */
  hostConcurrency?: number;
  /** 같은 사이트 요청 사이 간격(ms). */
  perHostGapMs?: number;
  /** 사이트당 최대 요청 수. */
  perHostMax?: number;
  /** 전체 상한(ms, 시작부터). 넘으면 남은 주소는 budget. */
  budgetMs?: number;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * 주소 목록을 사이트별로 한 번에 한 요청씩, 간격을 두고 가져온다. 같은 주소는 한 번만. 주소 → 결과 Map(키는 받은 주소 그대로).
 * 팝업·전시 날짜 확인과 뉴스 발행 시각 확인이 같이 쓴다.
 */
export async function fetchPagesPolitely(urls: string[], opts: PacedFetchOptions): Promise<Map<string, PageOutcome>> {
  const hostConcurrency = opts.hostConcurrency ?? 4;
  const gap = opts.perHostGapMs ?? 1_000;
  const perHostMax = opts.perHostMax ?? 25;
  const budget = opts.budgetMs ?? 150_000;
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const startedAt = now();

  const byHost = new Map<string, string[]>();
  for (const url of new Set(urls)) {
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {
      /* 잘못된 주소 — fetchPage 가 실패로 돌려준다 */
    }
    byHost.set(host, [...(byHost.get(host) ?? []), url]);
  }

  const pages = new Map<string, PageOutcome>();
  const hosts = [...byHost.entries()];
  let next = 0;
  const worker = async () => {
    while (next < hosts.length) {
      const [, list] = hosts[next++];
      for (let i = 0; i < list.length; i++) {
        if (i >= perHostMax) {
          pages.set(list[i], { ok: false, reason: "host-cap" });
          continue;
        }
        if (now() - startedAt > budget) {
          pages.set(list[i], { ok: false, reason: "budget" });
          continue;
        }
        if (i > 0) await wait(gap);
        pages.set(list[i], await opts.fetchPage(list[i]).catch(() => ({ ok: false as const, reason: "network" as const })));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(hostConcurrency, hosts.length) }, worker));
  return pages;
}

export interface VerifySummary {
  confirmed: number;
  corrected: number;
  unverified: number;
  /** 확인하지 못한 이유별 건수. */
  reasons: Record<string, number>;
  pages: number;
}

/**
 * 행사 목록의 날짜를 원문 페이지로 확인한다. 같은 주소는 한 번만 가져온다. 항목 → 결과 Map 을 돌려준다(입력은 바꾸지 않는다).
 */
export async function verifyEventDates<T extends DatedEvent>(
  items: T[],
  today: string,
  opts: VerifyOptions = {}
): Promise<{ results: Map<T, DateCheckResult>; summary: VerifySummary }> {
  const fetchPage = opts.fetchPage ?? fetchOverride ?? createPoliteFetcher();
  const hostConcurrency = opts.hostConcurrency ?? 4;
  const gap = opts.perHostGapMs ?? 1_000;
  const perHostMax = opts.perHostMax ?? 25;
  const budget = opts.budgetMs ?? 150_000;
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;

  const urls = [...new Set(items.filter((it) => it.link).map((it) => fetchableUrl(it.link!)))];
  const pages = await fetchPagesPolitely(urls, { fetchPage, hostConcurrency, perHostGapMs: gap, perHostMax, budgetMs: budget, wait, now });

  const results = new Map<T, DateCheckResult>();
  const summary: VerifySummary = { confirmed: 0, corrected: 0, unverified: 0, reasons: {}, pages: 0 };
  for (const it of items) {
    let r: DateCheckResult;
    if (!it.link) r = { status: "unverified", reason: "링크 없음" };
    else {
      const page = pages.get(fetchableUrl(it.link));
      if (!page) r = { status: "unverified", reason: "가져오지 않음" };
      else if (!page.ok) r = { status: "unverified", reason: `페이지 ${page.reason}` };
      else r = checkDatesInText(it, page.text, today);
    }
    results.set(it, r);
    summary[r.status]++;
    if (r.status === "unverified") {
      const key = r.reason.replace(/\(.*\)$/, "");
      summary.reasons[key] = (summary.reasons[key] ?? 0) + 1;
    }
  }
  summary.pages = [...pages.values()].filter((p) => p.ok).length;
  return { results, summary };
}

/** 판정 결과를 항목에 반영한다. corrected 면 날짜·표시 기간을 원문 값으로 바꾼다(태그·종료 필터는 호출부가 다시 계산). */
export function applyDateCheck<T extends { startDate: string | null; endDate: string | null; period: string }>(
  item: T,
  r: DateCheckResult | undefined
): T & { dateCheck?: DateCheckStatus } {
  if (!r) return item;
  if (r.status !== "corrected" || !r.startDate || !r.endDate) return { ...item, dateCheck: r.status };
  const dots = (s: string) => s.replace(/-/g, ".");
  return {
    ...item,
    startDate: r.startDate,
    endDate: r.endDate,
    period: r.startDate === r.endDate ? dots(r.startDate) : `${dots(r.startDate)}~${dots(r.endDate)}`,
    dateCheck: "corrected",
  };
}

export function logVerifySummary(label: string, s: VerifySummary): void {
  const reasons = Object.entries(s.reasons)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  log.info(
    `${label}: 원문 날짜 확인 — 확인 ${s.confirmed}, 교정 ${s.corrected}, 미확인 ${s.unverified}` +
      `${reasons ? ` (${reasons})` : ""}, 읽은 페이지 ${s.pages}`
  );
}
