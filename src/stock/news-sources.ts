import { canonicalUrl } from "../report/merge.ts";
import { log } from "../util/log.ts";
import type { StockNewsItem } from "../../shared/types.ts";

/**
 * 증시 브리핑 뉴스의 출처 규칙: **기사 하나는 뉴스 한 건**, 홍보성 사이트는 쓰지 않는다.
 *
 * 2026-12-22 08:00 미국 결산은 뉴스 8건이 기사 3개에서 나왔다(야후 실시간 중계 글 4건, The Company Chronicle 3건).
 * 프롬프트(NEWS_SOURCE_RULES, 미국장만)는 빈자리를 다른 기사로 채우게 하고, tidyNews(국내·미국)는 그래도 겹친 것을 합친다.
 */

/**
 * 제외 사이트. **사이트 자신의 안내에서 확인한 곳만** 넣는다 — 아래 셋 중 둘 이상:
 * 업체 글을 대신 써서 실어 주는 유료 상품 / 검색·AI 노출을 목적으로 내세움 / 실명 기자 없이 남의 보도를 엮음.
 * 보도자료 배포 서비스(PR Newswire 등)는 실적 발표 같은 1차 자료일 수 있어 넣지 않는다.
 * `name` 은 링크 없이 출처 이름만 온 항목을 거를 때 쓴다.
 */
export const EXCLUDED_NEWS_SITES: { domain: string; name: RegExp }[] = [
  // 2026-12-22 확인: 업체 글을 매달 써서 실어 주는 상품(월 30달러부터), "고객·Google·AI 비서가 찾게" 광고, 작성자 "Staff".
  { domain: "thecompanychronicle.com", name: /company\s*chronicle|컴퍼니\s*크로니클/i },
];

/**
 * 미국 브리핑의 news[] 작성 지침. 한국장에는 넣지 않는다 — 12-22 비교에서 한국장은 이런 문제가 없었고,
 * 지시를 넣은 두 번 모두 10분을 넘겼다(670·605초).
 */
export const NEWS_SOURCE_RULES = `  **기사 하나(같은 링크)는 뉴스 한 건이다.** 한 기사나 실시간 중계 글이 여러 주제를 다루면 대표 주제 한 건으로 묶고, 나머지 주제는
  **다른 기사를 검색해** 채워라. 건수를 채우려고 한 기사를 여러 건으로 나누지 마라.
  출처는 언론사, 거래소·공시·정부 자료, 회사 공식 발표를 쓴다(보도자료 배포 서비스에 실린 회사 발표도 된다). 돈을 받고 업체 홍보 글을
  실어 주거나 검색·AI 노출용으로 글을 찍어 내는 사이트는 열지도 인용하지도 말고(예: ${EXCLUDED_NEWS_SITES.map((s) => s.domain).join(", ")}), 같은 소식을 다룬 언론 기사를 찾아라.`;

/** 제외 사이트의 본문을 열지 못하게 하는 권한 규칙(Claude 경로만). 본문이 뉴스 밖 서술로 새는 것도 막는다. */
export const EXCLUDED_FETCH_RULES = EXCLUDED_NEWS_SITES.map((s) => `WebFetch(domain:${s.domain})`);

function isExcluded(n: StockNewsItem): boolean {
  const url = canonicalUrl(n.link);
  if (!url) return EXCLUDED_NEWS_SITES.some((s) => s.name.test(n.source));
  const host = new URL(url).hostname;
  return EXCLUDED_NEWS_SITES.some((s) => host === s.domain || host.endsWith(`.${s.domain}`));
}

/**
 * 제외 사이트를 빼고, 같은 기사(추적 매개변수·www 차이는 무시)를 가리키는 항목을 첫 항목 한 건으로 모은다.
 * 뒤 항목의 제목과 요약은 첫 항목의 요약 뒤에 붙여 내용을 버리지 않는다. 링크 없는 항목은 같은 기사인지 알 수 없어 그대로 둔다.
 */
export function tidyNews(items: StockNewsItem[]): StockNewsItem[] {
  const out: StockNewsItem[] = [];
  const byUrl = new Map<string, StockNewsItem>();
  let excluded = 0;
  let merged = 0;
  for (const n of items) {
    if (isExcluded(n)) {
      excluded++;
      continue;
    }
    const url = canonicalUrl(n.link);
    const first = url ? byUrl.get(url) : undefined;
    if (first) {
      const extra = n.summary ? `${n.title}: ${n.summary}` : n.title;
      first.summary = first.summary ? `${first.summary}\n· ${extra}` : extra;
      merged++;
      continue;
    }
    const item = { ...n };
    if (url) byUrl.set(url, item);
    out.push(item);
  }
  if (excluded || merged) {
    log.info(`증시 뉴스 정리 — ${items.length}건 → ${out.length}건 (같은 기사 합침 ${merged}, 제외 사이트 ${excluded})`);
  }
  return out;
}
