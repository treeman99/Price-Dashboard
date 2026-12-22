import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCurated } from "./curate.ts";
import { EXCLUDED_FETCH_RULES, tidyNews } from "./news-sources.ts";
import type { StockNewsItem } from "../../shared/types.ts";

const item = (title: string, link: string | null, over: Partial<StockNewsItem> = {}): StockNewsItem => ({
  title,
  source: "언론사",
  date: "2026-12-22",
  summary: `${title} 요약`,
  link,
  bucket: "산업·기업",
  ...over,
});

test("tidyNews — 한 기사가 두 건으로 오면 첫 항목 한 건에 내용을 모은다", () => {
  const url = "https://finance.yahoo.com/markets/live/stock-market-today-174326565.html";
  const input = [item("지수 상승", url), item("다른 기사", "https://www.cnbc.com/a.html"), item("아마존 개방", url)];
  const out = tidyNews(input);
  assert.deepEqual(out.map((n) => n.title), ["지수 상승", "다른 기사"]);
  assert.equal(out[0].link, url);
  assert.equal(out[0].summary, "지수 상승 요약\n· 아마존 개방: 아마존 개방 요약");
  assert.equal(input[0].summary, "지수 상승 요약", "입력은 바꾸지 않는다");
});

test("tidyNews — 추적 매개변수·www·끝 슬래시만 다른 주소는 같은 기사, 기사 번호가 다르면 다른 기사", () => {
  const out = tidyNews([
    item("a", "https://www.example.co.kr/news/articleView.html?idxno=1"),
    item("b", "https://example.co.kr/news/articleView.html?idxno=1&utm_source=x&fbclid=y#top"),
    item("c", "https://www.example.co.kr/news/articleView.html?idxno=2"),
  ]);
  assert.deepEqual(out.map((n) => n.title), ["a", "c"]);
});

test("tidyNews — 제외 사이트는 하위 도메인까지 빼고, 링크가 없으면 출처 이름으로 거른다", () => {
  const out = tidyNews([
    item("a", "https://thecompanychronicle.com/story/x"),
    item("b", "https://www.thecompanychronicle.com/story/y?utm_source=z"),
    item("c", "https://news.thecompanychronicle.com/z"),
    item("d", null, { source: "더컴퍼니크로니클" }),
    item("e", "https://finance.yahoo.com/e.html", { source: "더컴퍼니크로니클 / 야후 파이낸스" }),
  ]);
  assert.deepEqual(out.map((n) => n.title), ["e"], "링크가 멀쩡한 매체면 남긴다");
});

test("tidyNews — 멀쩡한 매체·보도자료 배포·공시와 링크 없는 뉴스는 그대로 남는다", () => {
  const input = [
    item("a", "https://www.chron.com/business/a"),
    item("b", "https://www.prnewswire.com/news-releases/b.html"),
    item("c", "https://www.sec.gov/Archives/edgar/data/1/c.htm"),
    item("d", "https://notthecompanychronicle.com/d"),
    item("e", null),
    item("f", null),
  ];
  assert.deepEqual(tidyNews(input), input);
});

test("normalizeCurated — 국내·미국 모두 정리를 거치고, 제외 사이트뿐이면 뉴스 0건이 된다(재조사 대상)", () => {
  const news = [item("a", "https://thecompanychronicle.com/s"), item("b", "https://x.com/1"), item("c", "https://x.com/1")];
  for (const market of ["kr", "us"] as const) {
    assert.equal(normalizeCurated({ news }, market).news.length, 1);
    assert.equal(normalizeCurated({ news: news.slice(0, 1) }, market).news.length, 0);
  }
});

test("열람 차단 규칙은 제외 사이트 도메인에만 걸린다", () => {
  assert.deepEqual(EXCLUDED_FETCH_RULES, ["WebFetch(domain:thecompanychronicle.com)"]);
});
