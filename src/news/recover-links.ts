import type { NewsItem } from "../../shared/types.ts";
import { log } from "../util/log.ts";
import { resolveRedirects, type ResolveOptions } from "../util/redirect-resolve.ts";
import { searchCitations, type SearchCitation } from "../util/search-citations.ts";

/**
 * 링크를 비워 온 기사의 원래 주소를 **그 모델이 읽은 검색 결과**에서 되찾는다(2026-12-20).
 *
 * 계기: 2026-12-16 09:00 회차에서 Gemini 가 검색 결과에 직접 주소가 적힌 기사만 link 를 채우고, 출처가 경유 주소로만 온 8건은 null 로
 * 보냈다(5건이 링크 없이 보고서에 실림). 그 경유 주소는 대화 기록에 그대로 남아 있다.
 *
 * 규칙 — 틀린 링크를 붙이느니 비워 둔다:
 * - **링크가 없는 기사만** 본다. 모델이 준 링크는 건드리지 않는다.
 * - 기사의 매체 이름과 출처 도메인이 같고, 제목·요약의 낱말이 그 출처가 달린 문장과 충분히 겹치며(MIN_SCORE), 같은 매체의 다른 기사보다
 *   뚜렷이 많이 겹칠 때만(MIN_MARGIN) 쓴다. 목록·첫 화면 주소와 이미 다른 기사가 쓴 주소는 쓰지 않는다.
 * - 실측(12-13~12-20 Gemini 뉴스 14회, 링크를 아는 236건을 가리고 시험): 되찾은 것의 94% 가 원래 기사와 같은 주소, 12-16 의 빈 8건 중 7건.
 */
const MIN_SCORE = 5;
const MIN_MARGIN = 4;
const CANDIDATES = 4;

/** 한글 매체 이름 → 도메인 핵심어(로마자 이름은 도메인과 바로 견준다). */
const OUTLET_DOMAIN: Record<string, string> = {
  연합뉴스: "yna", 한국경제: "hankyung", 매일경제: "mk", 조선일보: "chosun", 조선비즈: "chosun", 동아일보: "donga", 중앙일보: "joongang",
  전자신문: "etnews", 지디넷: "zdnet", 블로터: "bloter", 디지털데일리: "ddaily", 아이뉴스24: "inews24", 머니투데이: "mt", 뉴시스: "newsis",
  뉴스1: "news1", 한겨레: "hani", 경향신문: "khan", 서울경제: "sedaily", 헤럴드경제: "heraldcorp", 아시아경제: "asiae", 파이낸셜뉴스: "fnnews",
  디지털타임스: "dt", 인공지능신문: "aitimes", ai타임스: "aitimes", 이데일리: "edaily", 케이벤치: "kbench", 보안뉴스: "boannews",
  로이터: "reuters", 블룸버그: "bloomberg", 테크크런치: "techcrunch", 더버지: "theverge", 뉴욕타임스: "nytimes",
};

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "over", "about", "news", "new", "inc", "app"]);
const DOMAIN_NOISE = new Set(["www", "com", "co", "kr", "net", "org", "io", "news", "m", "en", "uk"]);

function words(s: string): Set<string> {
  const out = new Set<string>();
  for (const m of s.replace(/(?<=\d),(?=\d)/g, "").matchAll(/[A-Za-z][A-Za-z0-9.+-]{2,}|\d+(?:\.\d+)?|[가-힣]{2,}/g)) {
    const w = m[0].toLowerCase().replace(/[.+-]+$/, "");
    // 한 자리 숫자는 어디에나 있어 근거가 못 된다.
    if (!STOP.has(w) && !/^\d$/.test(w)) out.add(w);
  }
  return out;
}

function domainCore(domain: string): string {
  return domain.split(".").find((p) => p && !DOMAIN_NOISE.has(p)) ?? domain;
}

/** 매체 이름("PR Newswire"·"연합뉴스")과 출처 도메인("prnewswire.com"·"yna.co.kr")이 같은 곳인지. */
export function sameOutlet(source: string, domain: string): boolean {
  const name = source.trim().toLowerCase();
  const core = domainCore(domain);
  const alias = Object.keys(OUTLET_DOMAIN).find((k) => name.includes(k));
  if (alias) return core === OUTLET_DOMAIN[alias];
  const a = name.replace(/[^a-z0-9]/g, "");
  const c = core.replace(/[^a-z0-9]/g, "");
  return c.length >= 3 && (a.includes(c) || (a.length >= 3 && c.includes(a)));
}

/** 기사 주소로 쓸 수 있는지(첫 화면·목록 화면 제외). */
export function isArticleUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, "");
    if (/^\d+$/.test(u.searchParams.get("page") ?? "")) return false; // 목록의 n쪽(etnews.com/news/section.html?page=5)
    return path.length > 1 && !/articleList|\/section\.html$|\/(?:search|tag|category)(?:\/|$)|\/(?:news|newsroom|blog|press|articles|news-releases)$/i.test(path);
  } catch {
    return false;
  }
}

/** 같은 매체 출처 중 낱말이 많이 겹치는 순(제목 낱말은 두 배). */
function rank(item: NewsItem, citations: SearchCitation[]): { url: string; score: number }[] {
  const title = words(item.title);
  const all = words(`${item.title} ${item.summary}`);
  const best = new Map<string, number>();
  for (const c of citations) {
    const hits = c.sources.filter((s) => sameOutlet(item.source, s.domain));
    if (!hits.length) continue;
    let score = 0;
    for (const w of words(c.text)) if (all.has(w)) score += title.has(w) ? 2 : 1;
    for (const s of hits) if (score > (best.get(s.url) ?? 0)) best.set(s.url, score);
  }
  return [...best].map(([url, score]) => ({ url, score })).sort((a, b) => b.score - a.score);
}

const sameKey = (u: string): string => u.replace(/[?&]utm_[^#]*/i, "").replace(/\/+$/, "");

/** 링크 없는 기사에 원래 주소를 채운다. 순서·개수는 그대로다. 검색 기록이 없으면(Opus·GPT) 아무 일도 하지 않는다. */
export async function recoverMissingLinks(items: NewsItem[], label: string, opts: ResolveOptions = {}): Promise<NewsItem[]> {
  const missing = items.filter((it) => !it.link);
  if (!missing.length) return items;
  const citations = searchCitations(label);
  const used = new Set(items.filter((it) => it.link).map((it) => sameKey(it.link!)));
  const found = new Map<NewsItem, string>();
  for (const it of missing) {
    const top = rank(it, citations).slice(0, CANDIDATES);
    if (!top.length || top[0].score < MIN_SCORE) continue;
    const resolved = await resolveRedirects(top.map((t) => t.url), opts);
    const real = (u: string): string | null => resolved.get(u)?.url ?? null;
    const url = real(top[0].url);
    if (!url || !isArticleUrl(url) || used.has(sameKey(url))) continue;
    // 같은 기사가 검색마다 다른 경유 주소로 나온다 → 원래 주소가 다른 것만 경쟁 후보다.
    const rival = top.slice(1).find((t) => real(t.url) && sameKey(real(t.url)!) !== sameKey(url));
    if (rival && top[0].score - rival.score < MIN_MARGIN) continue;
    found.set(it, url);
    used.add(sameKey(url));
  }
  log.info(`${label}: 링크 없는 기사 ${missing.length}건 → 검색 기록에서 원래 주소 ${found.size}건 찾음`);
  return found.size ? items.map((it) => (found.has(it) ? { ...it, link: found.get(it)! } : it)) : items;
}
