// 검색 요약 본문에 적힌 주소 → 검색 근거의 원래 주소(2026-12-27). 본문 형식은 2026-12-23·12-27 09:00 Gemini 대화 기록 그대로다.
// 네트워크는 스텁이다.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { NewsItem } from "../../shared/types.ts";
import { preferCitedLinks, slugsDiffer } from "./cited-links.ts";
import { __clearSearchCitationsForTest, parseWrittenUrls, rememberSearchCitations } from "../util/search-citations.ts";

beforeEach(() => __clearSearchCitationsForTest());

const V = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
const Z = "https://zdnet.co.kr/view/?no=";
const FAKE_AI = `${Z}20261226162351`;
const FAKE_CB = `${Z}20261227080005`;

// 주소 줄에 출처 번호가 달린 모양
const ZDNET = `The search for "세레브라스, AI칩 수명 과장" returned the following summary:
1. **"너 없으면 외로워"…美, 청소년에 감정 호소하는 AI 금지**
   * URL: [${FAKE_AI}](${FAKE_AI}) (또는 \`zdnet.co.kr/view/20261226...\`)[1]

2. **세레브라스, AI칩 수명 과장 혐의로 피소**
   * URL: [${FAKE_CB}](${FAKE_CB})[2]

Sources:
[1] [zdnet.co.kr](${V}AI)
[2] [zdnet.co.kr](${V}CB)`;
// 주소 줄에 출처 번호가 없는 모양
const YNA_FAKE = "https://www.yna.co.kr/view/AKR20261227008100017";
const YNA = `* **기사 제목:** 국내서도 미공개 연구 AI 유출 의혹[1]
* **URL:** [연합뉴스 해당 기사 링크](${YNA_FAKE}) *(또는 연합뉴스 API 공통 리다이렉트 링크)*

Sources:
[1] [yna.co.kr](${V}YNA)`;

const REAL: Record<string, string> = {
  AI: `${Z}20261226143012`,
  CB: `${Z}20261227075511`,
  YNA: "https://www.yna.co.kr/view/AKR20261226042300017",
  LIST: "https://zdnet.co.kr/news/section.html?page=5",
};
const requested: string[] = [];
const fetchImpl = (async (u: string | URL | Request) => {
  requested.push(String(u));
  const to = REAL[String(u).slice(V.length)];
  return to ? new Response(null, { status: 302, headers: { location: to } }) : new Response(null, { status: 404 });
}) as typeof fetch;
const remember = (...contents: string[]) =>
  rememberSearchCitations("g", contents.map((content) => JSON.stringify({ type: "GENERIC", content })).join("\n"));
const item = (link: string | null, related: NewsItem["related"] = []): NewsItem =>
  ({ title: "제목", source: "매체", date: "2026-12-27", summary: "", link, related }) as NewsItem;
const run = async (...items: NewsItem[]) => (await preferCitedLinks(items, "g", { fetchImpl })).map((i) => i.link);

test("본문 주소를 같은 줄 출처와 짝짓고, 번호가 없으면 같은 사이트의 나머지 출처를 쓴다", () => {
  const z = parseWrittenUrls(ZDNET).filter((w) => w.url === FAKE_CB);
  assert.ok(z.length >= 1);
  assert.deepEqual([z[0].sameLine, z[0].sameResult], [[`${V}CB`], [`${V}AI`]]);
  assert.deepEqual(parseWrittenUrls(YNA), [{ url: YNA_FAKE, sameLine: [], sameResult: [`${V}YNA`] }]);
  assert.deepEqual(parseWrittenUrls(`URL: https://other.com/a[1]\n\nSources:\n[1] [yna.co.kr](${V}YNA)`), [], "다른 사이트 출처는 근거가 아니다");
});

test("요약이 지어낸 주소를 근거의 원래 주소로 바꾼다 — 관련 출처도 같이, 기사 사이트에는 요청하지 않는다", async () => {
  remember(ZDNET, YNA);
  requested.length = 0;
  const out = await preferCitedLinks([item(FAKE_AI, [{ label: "연합뉴스", link: YNA_FAKE }]), item(FAKE_CB)], "g", { fetchImpl });
  assert.deepEqual(out.map((i) => i.link), [REAL.AI, REAL.CB]);
  assert.deepEqual(out[0].related, [{ label: "연합뉴스", link: REAL.YNA }]);
  assert.ok(requested.every((u) => u.startsWith(V)));
});

test("근거와 같은 주소, 요약에 없던 주소, 빈 링크는 그대로 둔다", async () => {
  remember(YNA.replaceAll(YNA_FAKE, REAL.YNA.replace("www.", "m.")));
  const mobile = REAL.YNA.replace("www.", "m.");
  assert.deepEqual(await run(item(mobile), item("https://example.com/a"), item(null)), [mobile, "https://example.com/a", null]);
});

test("근거가 여러 기사이거나 목록 화면이거나 못 풀거나 이미 쓴 주소면 그대로 둔다", async () => {
  remember(ZDNET.replaceAll(")[2]", ")[1][2]"));
  assert.deepEqual(await run(item(FAKE_CB)), [FAKE_CB], "출처 두 개가 다른 기사");
  for (const bad of ["LIST", "DEAD"]) {
    remember(YNA.replaceAll("yna.co.kr", "zdnet.co.kr").replace(`${V}YNA`, `${V}${bad}`));
    const link = YNA_FAKE.replace("yna.co.kr", "zdnet.co.kr");
    assert.deepEqual(await run(item(link)), [link], bad);
  }
  remember(YNA);
  assert.deepEqual(await run(item(YNA_FAKE), item(REAL.YNA)), [YNA_FAKE, REAL.YNA]);
});

test("검색 기록이 없는 모델(Opus·GPT)의 링크는 건드리지 않는다", async () => {
  remember(ZDNET);
  const items = [item(FAKE_CB)];
  assert.equal(await preferCitedLinks(items, "opus", { fetchImpl }), items);
});

test("주소에 적힌 영어 제목이 다른 기사면 바꾸지 않는다", async () => {
  const F = "https://fortune.com/2026/12/26/";
  const asked = `${F}openais-greg-brockman-on-the-road-to-an-ipo-and-the-race-to-keep-humans-in-control-of-ai/`;
  REAL.OTHER = `${F}open-weight-ai-regulatory-capture-trace-act-safe-ai-act/`;
  remember(`* **URL:** ${asked}[1]\n\nSources:\n[1] [fortune.com](${V}OTHER)`);
  assert.deepEqual(await run(item(asked)), [asked]);
  const T = "https://thenextweb.com/news/";
  assert.equal(slugsDiffer(`${T}anthropics-new-api-beta-lets-claude-resume-cut-off-responses`, `${T}anthropic-resumable-messages-beta-claude-api-long-responses`), false);
  assert.equal(slugsDiffer(FAKE_AI, REAL.AI), false, "번호만 있는 주소는 견줄 수 없다");
});
