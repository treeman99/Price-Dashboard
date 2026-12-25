// 국내 브리핑의 '뉴스에 없는 거시 펄스' 칸 — 그 회차가 읽은 거시·섹터 펄스 중 이번 뉴스에 실리지 않은 것을 고른다.
//
// 거시 펄스는 프롬프트에 넣어도 본문에서 빠질 수 있다(2026-12-19~25 거시 펄스 29건 중 3건). 2026-12-25 사용자 결정으로 따로 보여 준다.
//
// ── '실렸는지'는 코드가 정한다 ──
// 모델에게 표시를 시키지 않는다. 프롬프트가 바뀌면 브리핑 자체가 달라지고, 모델이 잘못 표시하면 소식이 조용히 사라진다.
// 펄스 제목의 핵심 낱말이 뉴스 한 건의 '제목 + 문장 하나'에 거의 다 있을 때만 실린 것으로 본다. 애매하면 싣는다 —
// 뉴스와 한 번 겹치는 쪽이 빠뜨리는 쪽보다 낫다.
import { fingerprint, isSimilarIssue, severityRank, tokenize } from "../../shared/pulse.ts";
import { isRedirectUrl, unwrapRedirectParam } from "../../shared/redirect-url.ts";
import { safeHref } from "../../shared/url.ts";
import { PULSE_REDACTED } from "./pulse-prompt.ts";
import type { PulseAlertRecord, StockNewsItem, UnreportedPulse, UnreportedPulses } from "../../shared/types.ts";

/** 칸에 싣는 최대 건수(2026-12-25 사용자 결정). */
export const UNREPORTED_PULSE_MAX = 3;

/** 이 비율을 **넘게** 겹쳐야 실린 것으로 본다. 핵심 낱말 5개까지는 전부, 6개부터는 하나까지 빠져도 된다. */
const COVERED_RATIO = 0.8;

// ── 낱말 비교 ──

/** 같은 뜻의 다른 표기. 펄스와 뉴스는 다른 실행이라 같은 사건도 말이 갈린다. */
const SAME_WORDS: [RegExp, string][] = [
  [/美|(?<![가-힣])미(?=[\s·])/g, "미국"],
  [/中|(?<=·)중(?![가-힣])|(?<![가-힣])대중국?(?=\s)/g, "중국"],
  [/韓/g, "한국"],
  [/日/g, "일본"],
  [/(AI\s?)?칩/gi, "반도체"],
  [/가결/g, "통과"],
  [/웃돌|웃돈/g, "상회"],
  [/낮췄|낮추|하향/g, "강등"],
  [/법안/g, "법"],
];
/** 있어도 없어도 같은 사건인 낱말. 미국은 이 브리핑 어디에나 있어 단서가 되지 않는다. */
const NOISE = new Set(["미국", "보도", "발표", "관련", "전망", "예정", "수도"]);
/** 일을 없던 것으로 돌리는 말. 펄스와 뉴스 한쪽에만 있으면 같은 소식으로 보지 않는다. */
const REVERSAL = /거부|부결|무산|철회|취소|번복|부인|불발|폐기/;
const PARTICLE = /(으로|에서|까지|부터|에게|이나|했다|한다|하는|하고|하며|해|은|는|이|가|을|를|의|에|도|로|와|과|만)$/;

function normalize(s: string): string {
  return SAME_WORDS.reduce((t, [re, to]) => t.replace(re, to), s)
    .replace(/(\d),(?=\d)/g, "$1")
    .toLowerCase();
}

/** 제목 토막의 경계. */
const CLAUSE = /…|⋯|\.\.\./;

function wordsOf(text: string): string[] {
  const t = normalize(text);
  const numbers = (t.match(/\d[\d.]*(?:%|억|조|만|대|일|월|년|개월)?/g) ?? []).filter((n) => n.length > 1);
  const words = t
    .replace(/\d[\d.]*[%가-힣]*/g, " ")
    .split(/[^a-z가-힣&-]+/)
    .map((w) => (w.length > 2 ? w.replace(PARTICLE, "") : w))
    .filter((w) => w.length > 1 && !NOISE.has(w));
  return [...new Set([...words, ...numbers])];
}

/** "중국, 통제법 확정 시 희토류 수출 금지 검토"의 "통제법 확정 시". 뉴스는 조건을 자주 생략한다. */
const CONDITION = /(?<=,\s*)[^,]*?[가-힣]\s시\s+(?=\S)/;
/** 날짜·기간. 뉴스에 아예 없으면 생략한 세부이고, 다른 날짜가 있으면 다른 소식일 수 있다. */
const DATE = /^(\d[\d.]*(월|일|년|개월)|내년|올해|이달)$/;

/** 제목의 첫 토막('…' 앞)이 그 소식이고 뒤는 덧붙인 배경이다. 첫 토막이 너무 짧으면 제목 전체를 쓴다. */
function keyWords(raw: string): string[] {
  const headline = raw.replace(CONDITION, "");
  const main = wordsOf(headline.split(CLAUSE)[0]);
  return main.length >= 3 ? main : wordsOf(headline);
}

/** text 는 normalize 뒤 공백을 뺀 것. 붙여 쓰기·합성어가 갈리므로("수출통제법"/"수출통제 강화법") 세 글자부터는 두 글자씩 끊어 본다. */
function contains(text: string, word: string): boolean {
  if (/^\d/.test(word)) return new RegExp(`(?<![\\d.])${word.replace(/\./g, "\\.")}`).test(text);
  if (text.includes(word)) return true;
  if (!/^[가-힣]{3,}$/.test(word)) return false;
  let hit = 0;
  for (let i = 0; i < word.length - 1; i++) if (text.includes(word.slice(i, i + 2))) hit++;
  return hit / (word.length - 1) >= 0.6;
}

const squash = (s: string) => normalize(s).replace(/\s+/g, "");
const sentencesOf = (s: string) => s.split(/(?<=[가-힣)\]"'”’]\.)\s+|\n+/).filter((x) => x.trim());

/** 이 뉴스가 펄스 제목과 같은 사실을 전하는가. */
export function isReportedBy(headline: string, news: Pick<StockNewsItem, "title" | "summary">): boolean {
  const keys = keyWords(headline);
  if (!keys.length) return false;
  const numbers = keys.filter((k) => /^\d/.test(k));
  // 지표값(소수·%)이 다르면 낱말이 다 같아도 다른 발표다(지난달 수치·예상치).
  const figures = numbers.filter((n) => /[.%]/.test(n));
  // 주어. 제목에 주어가 없는 기사는 문장 하나만으로 판단한다 — "상원 통과" 기사의 "하원도 처리할 전망"이 "하원 통과"가 되면 안 된다.
  const actor = keys.find((k) => !/^\d/.test(k));
  // "상원 통과…하원으로"처럼 제목 한 줄에 두 소식이 들어가므로 토막마다 따로 본다.
  const clauses = news.title.split(CLAUSE).map(squash).filter(Boolean);
  const titles = !actor || contains(clauses[0] ?? "", actor) ? [clauses.join(""), ...clauses] : clauses;

  // 한국어 제목은 결말("통과"·"연장"·"거부")로 끝난다. 결말이 다르면 나머지 낱말이 다 같아도 다른 소식이다.
  const ending = keys.filter((k) => !/^\d/.test(k)).at(-1);
  const reversed = REVERSAL.test(headline.split(CLAUSE)[0]);

  // 날짜를 뺀 나머지. 이 소식을 말하는 문장에 날짜가 없을 때만, 나머지가 셋 이상이고 **전부** 맞아야 한다.
  const undated = keys.filter((k) => !DATE.test(k));
  const dated = [news.title, ...sentencesOf(news.summary)].map(squash).filter((t) => /\d(월|일|년|개월)/.test(t));
  const omitsDate = undated.length >= 3 && undated.length < keys.length && !dated.some((t) => undated.some((k) => contains(t, k)));

  const says = (text: string): boolean => {
    if (REVERSAL.test(text) !== reversed) return false;
    const hits = keys.filter((k) => contains(text, k));
    if (figures.some((f) => !hits.includes(f)) || (actor && !hits.includes(actor))) return false;
    if (hits.length / keys.length > COVERED_RATIO && (!ending || hits.includes(ending))) return true;
    if (omitsDate && undated.every((k) => hits.includes(k))) return true;
    // 숫자 둘 이상이 한 문장에서 모두 맞으면 말이 달라도 같은 발표다.
    return numbers.length >= 2 && numbers.every((n) => hits.includes(n)) && hits.length / keys.length >= 0.6;
  };
  const led = titles.filter((t) => !actor || contains(t, actor));
  return titles.some(says) || sentencesOf(news.summary).map(squash).some((s) => says(s) || led.some((t) => says(t + s)));
}

// ── 같은 사건 묶기 ──

/** 두 지문이 겹치는 정도(0~1). 지문은 'MACRO:' 뒤에 사건의 핵심어를 이은 것이다. */
function issueOverlap(a: string, b: string): number {
  const words = (f: string) => new Set(tokenize(f.slice(f.indexOf(":") + 1)));
  const A = words(a);
  const B = words(b);
  const same = [...A].filter((x) => B.has(x)).length;
  return same / (A.size + B.size - same || 1);
}

/** 같은 사건이거나, 같은 일의 방향이 뒤집힌 것. 뒤집힘은 문장이 많이 달라져 기준을 조금 낮춘다. */
function sameStory(a: PulseAlertRecord, b: PulseAlertRecord): boolean {
  if (isSimilarIssue(a.impact.headline, b.impact.headline)) return true;
  if (a.fingerprint === UNKNOWN_ISSUE || b.fingerprint === UNKNOWN_ISSUE) return false; // 사건을 알 수 없는 지문
  return issueOverlap(a.fingerprint, b.fingerprint) >= (a.impact.direction === b.impact.direction ? 0.6 : 0.5);
}
const UNKNOWN_ISSUE = fingerprint(null, "");

// ── 표시할 내용 ──

const KST_MS = 9 * 3_600_000;

/** 한국 시각 "HH:mm". 브리핑 날짜와 다른 날이면 "MM-DD HH:mm". */
function pulseClock(iso: string, briefingDate: string): string {
  const kst = new Date(Date.parse(iso) + KST_MS).toISOString();
  return kst.slice(0, 10) === briefingDate ? kst.slice(11, 16) : `${kst.slice(5, 10)} ${kst.slice(11, 16)}`;
}

/** "지디넷이 22일 보도했다"·"이미 알린 건에 더해진 사실이다"처럼 소식 자체가 없는 문장. "…라고 보도했다"는 내용이 있다. */
const NO_CONTENT = /(?<!고 )보도(했다|한 [^.]{0,20}내용이다)?(\([^)]*\))?\.?$|^이미 알린 .*사실이다\.?$/;
const SUMMARY_MAX = 200;

/** 저장된 판정 근거에서 소식을 말하는 첫 문장. 새로 쓰지 않는다. */
function summaryOf(r: PulseAlertRecord): string {
  const text = r.impact.rationale ?? "";
  if (text.includes(PULSE_REDACTED)) return "";
  const sentences = sentencesOf(text).map((s) => s.trim());
  // 권유 표현이 걸린 제목은 근거의 첫 문장으로 바뀌어 저장된다(normalizeImpact). 같은 문장을 두 번 보이지 않는다.
  const { headline } = r.impact;
  const repeated = (s: string) => s.startsWith(headline.replace(/…$/, ""));
  const line = sentences.find((s) => !NO_CONTENT.test(s) && !repeated(s)) ?? sentences.find((s) => s !== headline) ?? "";
  return line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX - 1)}…` : line;
}

/** 첫 번째로 쓸 수 있는 원래 기사 주소. 검색 경유 주소는 풀리는 것만 쓴다. */
function sourceOf(r: PulseAlertRecord): { source: string; link: string | null } {
  const sources = r.impact.sources ?? [];
  for (const s of sources) {
    const link = safeHref(isRedirectUrl(s.url) ? unwrapRedirectParam(s.url) : s.url);
    if (link) return { source: s.origin, link };
  }
  return { source: sources[0]?.origin ?? "", link: null };
}

/**
 * 뉴스에 실리지 않은 거시·섹터 펄스. 실을 것이 없으면 null 이고 화면·메일은 칸을 그리지 않는다.
 * 같은 사건은 최신 것 하나로 모은 **뒤에** 뉴스와 견준다 — 앞 소식만 실리고 뒤집힌 소식이 빠졌으면 최신 것이 나와야 한다.
 */
export function pickUnreportedPulses(
  macroNewestFirst: PulseAlertRecord[],
  news: Pick<StockNewsItem, "title" | "summary">[],
  briefingDate: string
): UnreportedPulses | null {
  const stories: { latest: PulseAlertRecord; severity: number }[] = [];
  for (const r of macroNewestFirst) {
    if (!r.impact.headline || r.impact.headline.includes(PULSE_REDACTED)) continue;
    const story = stories.find((s) => sameStory(s.latest, r));
    if (story) story.severity = Math.max(story.severity, severityRank(r.impact.severity));
    else stories.push({ latest: r, severity: severityRank(r.impact.severity) });
  }
  // 안정 정렬이라 중요도가 같으면 최신 순서가 유지된다.
  const missing = stories
    .filter((s) => !news.some((n) => isReportedBy(s.latest.impact.headline, n)))
    .sort((a, b) => b.severity - a.severity);
  if (!missing.length) return null;

  const items = missing.slice(0, UNREPORTED_PULSE_MAX).map(
    ({ latest }): UnreportedPulse => ({
      headline: latest.impact.headline,
      at: pulseClock(latest.createdAt, briefingDate),
      summary: summaryOf(latest),
      ...sourceOf(latest),
    })
  );
  return { items, more: missing.length - items.length };
}
