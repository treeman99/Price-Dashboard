// 국내 브리핑의 '뉴스에 없는 거시 펄스' 칸 — 그 회차가 읽은 거시·섹터 펄스 중 이번 뉴스에 실리지 않은 것을 고른다.
//
// 거시 펄스는 프롬프트에 넣어도 본문에서 빠질 수 있다(2026-12-19~25 거시 펄스 29건 중 3건). 2026-12-25 사용자 결정으로 따로 보여 준다.
//
// ── '실렸는지'는 코드 규칙이나 확인된 모델 표시가 정한다 ──
// 제목 비교만으로는 말이 다른 같은 소식을 놓쳤다("칩통제법 서명 거부"와 "수출통제법 서명 없이 발효 허용", 12-28 17:00).
// 그래서 뉴스를 쓴 모델이 겹치는 펄스를 함께 표시한다(2026-12-28 사용자 결정). 둘 중 하나라도 실렸다고 하면 뺀다.
// 표시가 틀리면 소식이 조용히 사라지므로 아래 readPulseMarks 가 확인한 것만 쓰고, 표시가 없으면 코드 규칙만으로 정한다.
//
// 코드 규칙: 펄스 제목의 핵심 낱말이 뉴스 한 건의 '제목 + 문장 하나'에 거의 다 있을 때만 실린 것으로 본다. 애매하면 싣는다 —
// 뉴스와 한 번 겹치는 쪽이 빠뜨리는 쪽보다 낫다.
//
// 결말이 다르면 실린 것이 아니지만, 같은 사건을 펄스보다 **늦은** 뉴스가 다뤘으면 옛 소식이라 역시 뺀다(2026-12-28 사용자 결정).
import { canonicalUrl } from "../report/merge.ts";
import { fingerprint, isSimilarIssue, severityRank, tokenize } from "../../shared/pulse.ts";
import { isRedirectUrl, unwrapRedirectParam } from "../../shared/redirect-url.ts";
import { safeHref } from "../../shared/url.ts";
import { PULSE_REDACTED } from "./pulse-prompt.ts";
import type { PulseAlertRecord, StockNewsItem, UnreportedPulse, UnreportedPulses } from "../../shared/types.ts";

/** 칸에 싣는 최대 건수(2026-12-25 사용자 결정). */
export const UNREPORTED_PULSE_MAX = 3;

const KST_MS = 9 * 3_600_000;
const kstIso = (iso: string) => new Date(Date.parse(iso) + KST_MS).toISOString();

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

// ── 더 늦은 뉴스가 뒤집은 옛 펄스 ──
//
// 12-28 08:00 회차: 뉴스는 "서명도, 거부권도 행사 않겠다"인데 칸에는 사흘 전 펄스 "서명할 것"이 실려 한 메일이 서로 어긋났다.
// 여기서는 결말을 뺀 나머지(누가·무엇을)로 같은 사건인지 보고, 뉴스가 더 늦을 때만 뺀다. 확실하지 않으면 싣는다.

/** 일의 단계나 결말. 이것만 다르면 같은 사건의 앞뒤 소식이다. */
const OUTCOME =
  /^(거부권?|부결|무산|철회|취소|번복|부인|불발|폐기|결렬|중단|보류|유보|연기|재?검토|예고|시사|임박|초읽기|잠정|합의|타결|통과|승인|확정|허용|방침|계획|추진|착수|돌입|강행|표결|처리|상정|서명|행사|부과|유예|시행|발효|결정|여부|미정|두고|보자|가능성|않.*|없이|최종|공식|전격|결국|끝내|오늘|내일|대통령|속보|단독|상보|종합)$/;
/** "서명할"·"인상키로"의 활용 꼬리. */
const VERB_TAIL = /(할|하기|하겠다|하지|키로|한|될|되지|됐다|된|않기)$/;
const stem = (w: string) => (w.length > 2 ? w.replace(VERB_TAIL, "") : w);
/** 한 자리에서 하나로 정해지는 결정. "인상 예고"의 결말이 "동결"일 수 있다. */
const RATE_MOVE = /^(인상|인하|동결)$/;
/** 일이 얼마나 정해졌는가: 0 미정, 1 예고, 2 확정(철회·부결 포함). */
function stageOf(lead: string): number {
  if (/여부|두고\s?보|미정|즉답|불투명|앞둬|앞두|앞둔|예정|전망|검토|고심|촉각/.test(lead)) return 0;
  if (/부결|무산|철회|취소|불발|폐기|결렬|중단|보류|유보|유예/.test(lead)) return 2;
  return /예고|계획|방침|시사|임박|추진|초읽기|가능성|[가-힣] 것/.test(lead) ? 1 : 2;
}
/** 앞선 발표를 바꿨다고 밝히는 말. */
const CHANGED = /번복|뒤집|바꾼|바꿨|바꿔|선회|돌아섰|돌아선|철회/;
/** "사흘 만에"처럼 바꾸기 전 발표가 같은 날의 것이 아니라는 말. */
const DAYS_AGO = /(이틀|사흘|나흘|닷새|엿새|이레|열흘|보름|일주일|한\s?달|\d+\s?(일|주|개월|달))\s?만에/;
const NEGATIVE = /거부|부결|무산|철회|취소|불발|폐기|결렬|중단|보류|유보|유예|연기|반대|않|없이/;

/** 제목의 첫 토막. "[속보]" 같은 머리표는 뗀다. */
const leadOf = (title: string) => title.replace(/^\s*(\[[^\]]*\]\s*)+/, "").split(CLAUSE)[0];

/** 같은 단위의 숫자가 서로 다르면 다른 회차·다른 달의 일이다. 한쪽에만 있으면 생략한 세부로 본다. */
function numbersConflict(a: string, b: string): boolean {
  const byUnit = (s: string) => {
    const units = new Map<string, Set<string>>();
    for (const [, n, unit] of s.matchAll(/(\d[\d.,]*)\s*(%|개월|분기|차|호|월|일|년|조|억|만|대)?/g))
      units.set(unit ?? "", (units.get(unit ?? "") ?? new Set()).add(n));
    return units;
  };
  const B = byUnit(b);
  return [...byUnit(a)].some(([unit, ns]) => B.has(unit) && ![...ns].some((n) => B.get(unit)!.has(n)));
}

/** 뉴스 제목이 펄스와 같은 주어의 같은 일을 다루는가. 결말은 보지 않는다. */
function isSameEvent(pulseLead: string, newsLead: string): boolean {
  const wordsIn = (s: string) => wordsOf(s).filter((w) => !/^\d/.test(w)).map(stem);
  const core = wordsIn(pulseLead).filter((w) => !OUTCOME.test(w));
  const words = wordsIn(newsLead);
  // 주어까지 셋은 맞아야 한다. 뉴스의 주어(첫 낱말)가 다르면 그 일에 대한 다른 쪽의 반응이다.
  if (core.length < 3 || !words.length || !contains(words[0], core[0])) return false;
  const text = squash(newsLead);
  const has = (w: string) => contains(text, w) || (RATE_MOVE.test(w) && words.some((x) => RATE_MOVE.test(x)));
  if (!core.every(has) || numbersConflict(pulseLead, newsLead)) return false;
  // 뉴스 제목에 펄스에 없던 내용이 하나라도 있으면 다른 일일 수 있다("서명" 뒤의 "예외 승인").
  return words.every((w) => OUTCOME.test(w) || RATE_MOVE.test(w) || core.some((c) => contains(w, c) || contains(c, w)));
}

/**
 * 같은 날 뉴스가 펄스 뒤에 나왔다는 근거. 뉴스에는 날짜만 있어 앞뒤를 알 수 없으므로, 본문이 **펄스와 같은 입장**을
 * 바꿨다고 밝힐 때만 인정한다. 바꾼 것이 며칠 전 발표면 오늘 펄스는 그 뒤의 새 소식일 수 있다.
 */
function saysItChanged(pulseLead: string, day: number, summary: string): boolean {
  if (CHANGED.test(pulseLead)) return false;
  const [, ...topic] = wordsOf(pulseLead).filter((w) => !/^\d/.test(w)).map(stem);
  return sentencesOf(summary).some((s) => {
    const at = s.search(CHANGED);
    if (at < 0 || DAYS_AGO.test(s)) return false;
    const before = s.slice(0, at);
    const dates = [...before.matchAll(/(\d{1,2})일/g)].map((m) => Number(m[1]));
    if (dates.some((d) => d !== day)) return false;
    return NEGATIVE.test(before) === NEGATIVE.test(pulseLead) && topic.some((w) => contains(squash(before), w));
  });
}

/** 이 뉴스가 펄스와 같은 사건의 더 늦은 소식인가. */
export function isSupersededBy(
  pulse: PulseAlertRecord,
  news: Pick<StockNewsItem, "title" | "summary" | "date">
): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(news.date)) return false;
  const pulseDate = kstIso(pulse.createdAt).slice(0, 10);
  if (news.date < pulseDate) return false;
  const pulseLead = leadOf(pulse.impact.headline);
  const newsLead = leadOf(news.title);
  if (!isSameEvent(pulseLead, newsLead)) return false;
  if (news.date === pulseDate) return saysItChanged(pulseLead, Number(pulseDate.slice(8)), news.summary);
  // 하루 늦게 나온 기사가 펄스 앞의 상태를 전하는 일이 있다. 펄스보다 덜 정해진 상태를 전하는 뉴스로는 빼지 않는다.
  return stageOf(newsLead) >= stageOf(pulseLead);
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

// ── 모델의 표시 ──

type News = Pick<StockNewsItem, "title" | "summary" | "date"> & { link?: string | null };

/** 모델이 낸 표시 원본과, 프롬프트의 [P1]… 이 가리키는 펄스. */
export interface PulseMarks {
  raw: unknown;
  labeled: PulseAlertRecord[];
}

const brief = (v: unknown) => {
  const s = (typeof v === "string" ? v : (JSON.stringify(v) ?? "없음")).replace(/\s+/g, " ");
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
};

/**
 * 표시를 확인한다. 쓸 수 있는 것은 펄스 id → 뉴스로, 버린 것은 이유와 함께 돌려준다.
 * 뉴스는 거르기가 끝난 최종 목록에서 link 로 찾는다. 빠진 뉴스는 찾지 못하고, 같은 기사로 합쳐진 뉴스는 합쳐진 쪽을 찾는다.
 */
export function readPulseMarks<N extends News>(
  { raw, labeled }: PulseMarks,
  news: N[]
): { marked: Map<number, N>; ignored: string[] } {
  const marked = new Map<number, N>();
  const ignored: string[] = [];
  if (raw == null) return { marked, ignored };
  if (!Array.isArray(raw)) return { marked, ignored: [`형식 오류(${brief(raw)})`] };
  for (const m of raw as ({ pulse?: unknown; link?: unknown } | null)[]) {
    const label = /^\[?P?(\d+)\]?$/i.exec(String(m?.pulse ?? "").trim())?.[1];
    const url = typeof m?.link === "string" ? canonicalUrl(m.link) : null;
    const pulse = label ? labeled[Number(label) - 1] : undefined;
    const item = url ? news.find((n) => canonicalUrl(n.link) === url) : undefined;
    if (!label || !url) ignored.push(`형식 오류(${brief(m)})`);
    else if (!pulse) ignored.push(`P${label}(없는 펄스)`);
    else if (!item) ignored.push(`P${label} ${pulse.impact.headline}(최종 뉴스에 없는 기사 ${brief(m?.link)})`);
    else if (!sharesTopic(pulse.impact.headline, item))
      ignored.push(`P${label} ${pulse.impact.headline}(겹치는 핵심어 부족: 뉴스 "${item.title}")`);
    else marked.set(pulse.id, item);
  }
  return { marked, ignored };
}

/**
 * 명백히 엉뚱한 뉴스를 가리켰는지만 본다: 제목의 핵심어가 뉴스에 둘은 있어야 한다. 더 따지면 표현만 다른 짝까지 막는다.
 * 하나로는 '중국'·'반도체' 같은 말 때문에 거의 거르지 못한다(지난 펄스×뉴스 무작위 짝에서 하나 이상 34%, 둘 이상 11%.
 * "칩통제법 서명 거부"와 "수출통제법 서명 없이 발효 허용"은 다섯이 겹친다).
 */
function sharesTopic(headline: string, news: News): boolean {
  const text = squash(`${news.title} ${news.summary}`);
  const words = wordsOf(headline);
  return words.filter((w) => contains(text, w)).length >= Math.min(2, words.length || 1);
}

// ── 표시할 내용 ──

/** 한국 시각 "HH:mm". 브리핑 날짜와 다른 날이면 "MM-DD HH:mm". */
function pulseClock(iso: string, briefingDate: string): string {
  const kst = kstIso(iso);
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

export interface MacroPulseReview {
  picked: UnreportedPulses | null;
  /** 코드 규칙으로 뺀 펄스 제목. */
  byRule: string[];
  /** 코드 규칙은 못 잡고 모델 표시로 뺀 펄스와 그 뉴스 제목. */
  byMark: { pulse: string; news: string }[];
  ignored: string[];
}

/**
 * 뉴스에 실리지 않은 거시·섹터 펄스. 더 늦은 뉴스가 뒤집은 옛 소식도 뺀다. 실을 것이 없으면 null 이고 화면·메일은 칸을 그리지 않는다.
 * 같은 사건은 최신 것 하나로 모은 **뒤에** 뉴스와 견준다 — 앞 소식만 실리고 뒤집힌 소식이 빠졌으면 최신 것이 나와야 한다.
 */
export function reviewMacroPulses(
  macroNewestFirst: PulseAlertRecord[],
  news: News[],
  briefingDate: string,
  marks: PulseMarks = { raw: null, labeled: [] }
): MacroPulseReview {
  const { marked, ignored } = readPulseMarks(marks, news);
  const stories: { latest: PulseAlertRecord; severity: number }[] = [];
  for (const r of macroNewestFirst) {
    if (!r.impact.headline || r.impact.headline.includes(PULSE_REDACTED)) continue;
    const story = stories.find((s) => sameStory(s.latest, r));
    if (story) story.severity = Math.max(story.severity, severityRank(r.impact.severity));
    else stories.push({ latest: r, severity: severityRank(r.impact.severity) });
  }
  const latestIds = new Set(stories.map((s) => s.latest.id));
  for (const r of macroNewestFirst)
    if (marked.has(r.id) && !latestIds.has(r.id)) ignored.push(`${r.impact.headline}(더 새 펄스가 있거나 가려진 제목)`);
  const byRule: string[] = [];
  const byMark: MacroPulseReview["byMark"] = [];
  const missing = stories.filter(({ latest }) => {
    const { headline } = latest.impact;
    // 브리핑보다 뒤인 날짜는 모델이 잘못 적은 것이라 앞뒤를 따지는 데 쓰지 않는다.
    const covered = news.some((n) => isReportedBy(headline, n) || (n.date <= briefingDate && isSupersededBy(latest, n)));
    // 표시도 같은 사건의 최신 펄스에 붙은 것만 쓴다. 앞 소식만 실렸으면 최신 소식은 나와야 한다.
    const by = marked.get(latest.id);
    if (covered) byRule.push(headline);
    else if (by) byMark.push({ pulse: headline, news: by.title });
    return !covered && !by;
  });
  // 안정 정렬이라 중요도가 같으면 최신 순서가 유지된다.
  missing.sort((a, b) => b.severity - a.severity);
  if (!missing.length) return { picked: null, byRule, byMark, ignored };

  const items = missing.slice(0, UNREPORTED_PULSE_MAX).map(
    ({ latest }): UnreportedPulse => ({
      headline: latest.impact.headline,
      at: pulseClock(latest.createdAt, briefingDate),
      summary: summaryOf(latest),
      ...sourceOf(latest),
    })
  );
  return { picked: { items, more: missing.length - items.length }, byRule, byMark, ignored };
}
