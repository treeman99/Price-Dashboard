import type { NewsItem } from "../../shared/types.ts";
import { canonicalUrl } from "../report/merge.ts";
import { log } from "../util/log.ts";
import { resolveRedirects, type ResolveOptions } from "../util/redirect-resolve.ts";
import { writtenUrls } from "../util/search-citations.ts";
import { isArticleUrl } from "./recover-links.ts";

/**
 * 모델이 **검색 요약 본문에 적힌 주소**를 링크로 가져왔으면, 같은 자리에 달린 검색 근거(경유 주소)의 원래 주소로 바꾼다(2026-12-27).
 *
 * 계기: 2026-12-27 09:00 회차에서 Gemini 링크 21건 중 7건이 없는 페이지였다. 요약을 쓰는 모델이 "URL: https://zdnet.co.kr/view/?no=…[1]"
 * 처럼 주소를 지어냈고, Gemini 는 그것을 그대로 옮겼다. 바로 옆 출처 [1] 에는 진짜 기사로 가는 경유 주소가 있었다.
 *
 * 규칙 — 확실할 때만 바꾼다. 기사 사이트에는 요청하지 않는다(경유 주소의 Location 만 읽는다):
 * - 본문에 적힌 주소와 **같은 사이트** 출처만 본다. 주소가 적힌 줄의 출처를 먼저, 없으면 그 검색 결과의 나머지 출처를 본다.
 * - 근거 중 하나라도 적힌 주소와 같으면 맞는 주소다 → 그대로 둔다.
 * - 근거가 가리키는 기사가 **딱 하나**일 때만 바꾼다. 여럿이거나, 목록 화면이거나, 다른 기사가 이미 쓴 주소면 그대로 둔다.
 * - 두 주소에 모두 영어 제목이 들어 있는데 낱말이 거의 안 겹치면 다른 기사다 → 그대로 둔다(2026-12-27 포춘: 브록만 인터뷰를 찾는 검색에
 *   같은 날의 다른 칼럼이 근거로 달렸다). 번호만 있는 주소(국내 매체 대부분)는 이 확인을 할 수 없다.
 */
const MIN_SLUG_WORDS = 4;
const MIN_SLUG_SHARED = 2;

function slugWords(url: string): Set<string> {
  return new Set(new URL(url).pathname.split("/").at(url.endsWith("/") ? -2 : -1)!.toLowerCase().match(/[a-z]{4,}/g) ?? []);
}

/** 주소에 적힌 제목이 서로 다른 기사임을 보여 주는가. 견줄 낱말이 부족하면 false. */
export function slugsDiffer(a: string, b: string): boolean {
  const [x, y] = [slugWords(a), slugWords(b)];
  if (x.size < MIN_SLUG_WORDS || y.size < MIN_SLUG_WORDS) return false;
  return [...x].filter((w) => y.has(w)).length < MIN_SLUG_SHARED;
}

export async function preferCitedLinks(items: NewsItem[], label: string, opts: ResolveOptions = {}): Promise<NewsItem[]> {
  const byUrl = new Map<string, { sameLine: Set<string>; sameResult: Set<string> }>();
  for (const w of writtenUrls(label)) {
    const key = canonicalUrl(w.url);
    if (!key) continue;
    const e = byUrl.get(key) ?? { sameLine: new Set(), sameResult: new Set() };
    w.sameLine.forEach((u) => e.sameLine.add(u));
    w.sameResult.forEach((u) => e.sameResult.add(u));
    byUrl.set(key, e);
  }
  const evidence = (link: string | null | undefined) => byUrl.get(canonicalUrl(link) ?? "");
  const links = new Set(items.flatMap((it) => [it.link, ...it.related.map((r) => r.link)]).filter((l): l is string => !!l && !!evidence(l)));
  if (!links.size) return items;

  const resolved = await resolveRedirects([...links].flatMap((l) => [...evidence(l)!.sameLine, ...evidence(l)!.sameResult]), opts);
  const articles = (from: Set<string>): Map<string, string> => {
    const out = new Map<string, string>();
    for (const u of from) {
      const real = resolved.get(u)?.url;
      if (real && isArticleUrl(real)) out.set(canonicalUrl(real)!, real);
    }
    return out;
  };
  const used = new Set(items.map((it) => canonicalUrl(it.link)));
  const swap = new Map<string, string>();
  let confirmed = 0;
  for (const link of links) {
    const e = evidence(link)!;
    const line = articles(e.sameLine);
    const rest = articles(e.sameResult);
    const key = canonicalUrl(link)!;
    if (line.has(key) || rest.has(key)) {
      confirmed++;
      continue;
    }
    const pick = line.size ? line : rest;
    if (pick.size !== 1) continue;
    const [[realKey, real]] = pick;
    if (used.has(realKey) || slugsDiffer(link, real)) continue;
    used.add(realKey);
    swap.set(link, real);
  }
  log.info(
    `${label}: 검색 요약에 적힌 주소 ${links.size}건 — 검색 근거와 같음 ${confirmed}, 근거의 주소로 바꿈 ${swap.size}, 판단 못해 그대로 ${links.size - confirmed - swap.size}`
  );
  if (!swap.size) return items;
  return items.map((it) => ({
    ...it,
    link: it.link ? swap.get(it.link) ?? it.link : it.link,
    related: it.related.map((r) => (swap.has(r.link) ? { ...r, link: swap.get(r.link)! } : r)),
  }));
}
