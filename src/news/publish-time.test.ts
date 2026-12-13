// 뉴스 발행 시각 원문 확인(2026-12-13 주간 개선): 날짜만 온 기사의 시각을 원문 메타에서 채우는지.
//
// 픽스처는 합성 마크업이 아니라 2026-12-13 실제 페이지에서 메타·JSON-LD·시각 태그만 잘라 둔 것이다
// (src/news/fixtures/publish-time/ — 첫 줄 주석에 원래 주소). 기대 시각은 그 페이지에 보이는 입력 시각과 맞춰 확인했다.
//
// ⚠️ DB_PATH 를 임시 디렉터리로 돌린 뒤 동적 import 한다(운영 data/ 를 건드리지 않게). 모델 호출·네트워크는 스텁이다.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-news-pagetime-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
fs.writeFileSync(path.join(tmpDir, "news-categories.json"), JSON.stringify([{ key: "ai", label: "AI", emoji: "🤖", color: "#000" }]));

const {
  extractPublishedAt,
  parsePageTimestamp,
  isMidnightPlaceholder,
  isArticleLikeUrl,
  needsPageTime,
  fillPublishTimes,
  __setPageTimeFetchForTest,
} = await import("./publish-time.ts");
const { __setAgentQueryDepsForTest } = await import("../util/agent-query.ts");
const { curateNews } = await import("./curate.ts");
const { checkRecency } = await import("../util/recency.ts");

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "publish-time");
function fixture(name: string): { html: string; url: string } {
  const html = fs.readFileSync(path.join(FIX, name), "utf8");
  return { html, url: /fixture: (\S+)/.exec(html)![1] };
}
const at = (name: string) => {
  const { html, url } = fixture(name);
  const r = extractPublishedAt(html, url);
  return r ? { iso: r.at.toISOString(), via: r.via } : null;
};

test("실제 마크업: JSON-LD·메타·GitHub 릴리스에서 발행 시각을 읽는다", () => {
  // 한국 매체(NDSoft 계열 articleView) — 메타 +09:00. 이 기사는 실제로 2025-11-08 기사였다(12-11 보고서에 '오늘'로 실림).
  assert.deepEqual(at("aitimes-kr-meta-kst.html"), { iso: "2025-11-08T09:38:46.000Z", via: "meta:article:published_time" });
  // JSON-LD 가 메타보다 먼저. 화면 '입력 2026.11.27 16:00'(GPT 는 12-13 14:45 로 적었다).
  assert.deepEqual(at("epnc-co-kr-jsonld.html"), { iso: "2026-11-27T07:00:00.000Z", via: "json-ld" });
  // WordPress(Yoast) @graph 안의 Article 노드.
  assert.deepEqual(at("techcrunch-jsonld-graph.html"), { iso: "2026-12-10T21:14:59.000Z", via: "json-ld" });
  assert.deepEqual(at("zdnet-co-kr-jsonld.html"), { iso: "2026-12-06T00:29:42.000Z", via: "json-ld" });
  // `pubDate` 값이 '2026-12-07 [14:49:33]' — 시간대 없음이지만 .kr 한국어 페이지라 한국시간.
  assert.deepEqual(at("ddaily-co-kr-pubdate-brackets.html"), { iso: "2026-12-07T05:49:33.000Z", via: "meta:pubdate" });
  assert.deepEqual(at("devdiscourse-itemprop.html"), { iso: "2026-12-07T04:45:54.000Z", via: "meta:datepublished" });
  assert.deepEqual(at("cp24-meta-utc.html"), { iso: "2026-12-09T01:15:49.000Z", via: "meta:article:published_time" });
  // GitHub API publishedAt 과 같다(rust-v0.175.0 = 2026-12-09T01:53:45Z).
  assert.deepEqual(at("github-release.html"), { iso: "2026-12-09T01:53:45.000Z", via: "github-release" });
});

test("실제 마크업: 시간대 없는 영어 페이지·기계가 읽는 시각이 없는 페이지는 null", () => {
  assert.equal(at("decrypt-no-timezone.html"), null, "decrypt.co `2026-12-09T16:16:03`(시간대 없음) — 어느 시간대인지 몰라 쓰지 않는다");
  assert.equal(at("ithome-no-machine-time.html"), null);
});

test("UTC 자정 정각은 날짜 자리표시로 본다(anthropic.com 은 12-11 게시인데 12-10T00:00:00.000Z)", () => {
  const r = at("anthropic-midnight-utc.html");
  assert.equal(r?.iso, "2026-12-10T00:00:00.000Z");
  assert.equal(isMidnightPlaceholder(new Date(r!.iso)), true);
  assert.equal(isMidnightPlaceholder(new Date("2026-12-12T00:00:00+09:00")), false, "한국시간 자정(엠바고)은 실제 시각");
  assert.equal(isMidnightPlaceholder(new Date("2026-12-10T00:00:01Z")), false);
});

test("parsePageTimestamp: 시간대 형식, 시각 없는 값, 한국시간 가정", () => {
  const iso = (s: string, kst = false) => parsePageTimestamp(s, kst)?.toISOString() ?? null;
  assert.equal(iso("2026-12-12T12:01:00+09:00"), "2026-12-12T03:01:00.000Z");
  assert.equal(iso("2026-12-12T12:01:00+0900"), "2026-12-12T03:01:00.000Z");
  assert.equal(iso("2026-12-12T12:01:00+09"), "2026-12-12T03:01:00.000Z");
  assert.equal(iso("2026-12-12T03:01:00.123Z"), "2026-12-12T03:01:00.000Z");
  assert.equal(iso("2026.12.12 12:01"), null, "시간대 없음 + 한국 페이지 아님");
  assert.equal(iso("2026.12.12 12:01", true), "2026-12-12T03:01:00.000Z");
  assert.equal(iso("Fri, 11 Dec 2026 10:00:00 GMT"), "2026-12-11T10:00:00.000Z");
  assert.equal(iso("2026-12-12"), null, "날짜만");
  assert.equal(iso("2026-12-12", true), null);
  assert.equal(iso("1970-01-01T00:00:00Z"), null, "말이 안 되는 해");
  assert.equal(iso("December 12, 2026"), null);
});

test("원문을 열 대상: 시각 없이 어제·오늘 날짜, 기사 주소일 때만", () => {
  const w = { start: new Date("2026-12-12T09:00:00+09:00"), end: new Date("2026-12-13T09:00:00+09:00"), hours: 24 };
  const base = { link: "https://news.example.com/a/1", publishedAt: null as string | null };
  assert.equal(needsPageTime({ ...base, date: "2026-12-13" }, w), true);
  assert.equal(needsPageTime({ ...base, date: "2026-12-12" }, w), true, "어제 날짜(09:00 회차에선 지금 규칙으로 통째로 빠지던 것)");
  assert.equal(needsPageTime({ ...base, date: "2026-12-11" }, w), false);
  assert.equal(needsPageTime({ ...base, date: "2026-12-13", publishedAt: "2026-12-13T08:00:00+09:00" }, w), false, "시각이 있으면 열지 않는다");
  assert.equal(needsPageTime({ ...base, date: "2026-12-13", link: null as unknown as string }, w), false);
  assert.equal(needsPageTime({ ...base, date: "2026-12-13", link: "https://www.macrumors.com/" }, w), false, "첫 화면은 기사 페이지가 아니다");
  assert.equal(isArticleLikeUrl("https://www.macrumors.com"), false);
  assert.equal(isArticleLikeUrl("https://x.example/?p=12"), true);
  assert.equal(isArticleLikeUrl("not a url"), false);
});

const metaPage = (iso: string) => `<html lang="en"><head><meta property="article:published_time" content="${iso}"></head></html>`;

test("fillPublishTimes: 시각을 채우고(묵은 기사는 구간 밖으로), 미래·자정 자리표시·차단·시각 없음은 그대로 둔다", async () => {
  const w = { start: new Date("2026-12-12T17:00:00+09:00"), end: new Date("2026-12-13T17:00:00+09:00"), hours: 24 };
  const mk = (title: string, date: string, link: string | null, publishedAt: string | null = null) => ({
    title, source: "s", date, publishedAt, summary: "", link, related: [],
  });
  const items = [
    mk("오늘 기사", "2026-12-13", "https://a.example/fresh"),
    mk("1년 전 기사", "2026-12-13", "https://b.example/old"),
    mk("미래 시각", "2026-12-13", "https://c.example/future"),
    mk("자정 자리표시", "2026-12-13", "https://d.example/midnight"),
    mk("차단", "2026-12-13", "https://e.example/blocked"),
    mk("시각 없음", "2026-12-13", "https://f.example/none"),
    mk("모델이 시각을 준 기사", "2026-12-13", "https://g.example/timed", "2026-12-13T10:00:00+09:00"),
    mk("어제 날짜·구간 안", "2026-12-12", "https://h.example/yesterday"),
  ];
  const snapshot = JSON.stringify(items);
  const pages: Record<string, string> = {
    "https://a.example/fresh": metaPage("2026-12-13T11:20:00+09:00"),
    "https://b.example/old": metaPage("2025-11-08T18:38:46+09:00"),
    "https://c.example/future": metaPage("2026-12-13T20:00:00+09:00"),
    "https://d.example/midnight": metaPage("2026-12-13T00:00:00.000Z"),
    "https://f.example/none": "<html><head><title>x</title></head></html>",
    "https://h.example/yesterday": metaPage("2026-12-12T21:30:00+09:00"),
  };
  const asked: string[] = [];
  const r = await fillPublishTimes(items, w, {
    now: () => w.end.getTime(),
    fetchPage: async (link) => {
      asked.push(link);
      if (link === "https://e.example/blocked") return { ok: false, reason: "http" };
      return { ok: true, text: pages[link] };
    },
  });
  assert.equal(JSON.stringify(items), snapshot, "입력은 바꾸지 않는다");
  assert.equal(r.items.length, items.length);
  assert.ok(!asked.includes("https://g.example/timed"), "시각이 있는 기사는 열지 않는다");
  const by = Object.fromEntries(r.items.map((x) => [x.title, x]));
  assert.equal(by["오늘 기사"].publishedAt, "2026-12-13T11:20:00+09:00");
  assert.equal(by["1년 전 기사"].publishedAt, "2025-11-08T18:38:46+09:00");
  assert.equal(by["1년 전 기사"].date, "2025-11-08");
  assert.equal(by["어제 날짜·구간 안"].publishedAt, "2026-12-12T21:30:00+09:00");
  for (const t of ["미래 시각", "자정 자리표시", "차단", "시각 없음"]) assert.equal(by[t].publishedAt, null, t);
  assert.deepEqual(r.summary, { candidates: 7, resolved: 3, noTime: 1, failed: { http: 1 }, rejected: 2, stale: 1 });
  // 이후 구간 판정: 묵은 기사는 빠지고, 확인한 기사는 '시각 미확인'이 아니게 된다.
  const verdict = (t: string) => {
    const c = checkRecency(by[t], w);
    return c.ok ? (c.approx ? "approx" : "exact") : c.reason;
  };
  assert.equal(verdict("오늘 기사"), "exact");
  assert.equal(verdict("1년 전 기사"), "old");
  assert.equal(verdict("어제 날짜·구간 안"), "exact");
  assert.equal(verdict("시각 없음"), "approx", "못 찾으면 지금처럼 날짜로 보수적 판정");
});

test("fillPublishTimes: 시간 상한을 넘기면 남은 기사는 그대로 둔다(fail-open), 대상이 없으면 요청하지 않는다", async () => {
  const w = { start: new Date("2026-12-12T17:00:00+09:00"), end: new Date("2026-12-13T17:00:00+09:00"), hours: 24 };
  const items = [1, 2, 3].map((i) => ({
    title: `t${i}`, source: "s", date: "2026-12-13", publishedAt: null, summary: "", link: `https://same.example/${i}`, related: [],
  }));
  let clock = w.end.getTime(); // 같은 시계를 미래 시각 판정에도 쓰므로 실행 시각에서 시작
  const r = await fillPublishTimes(items, w, {
    budgetMs: 1_000,
    now: () => clock,
    fetchPage: async () => {
      clock += 5_000; // 첫 요청이 5초 — 이후는 상한 초과
      return { ok: true, text: metaPage("2026-12-13T11:20:00+09:00") };
    },
  });
  assert.equal(r.summary.resolved, 1);
  assert.equal(r.summary.failed.budget, 2);
  assert.deepEqual(r.items.slice(1).map((x) => x.publishedAt), [null, null]);

  let calls = 0;
  const none = await fillPublishTimes([{ ...items[0], publishedAt: "2026-12-13T10:00:00+09:00" }], w, {
    fetchPage: async () => {
      calls++;
      return { ok: false, reason: "network" };
    },
  });
  assert.equal(calls, 0);
  assert.equal(none.summary.candidates, 0);
});

test("curateNews 배선: 날짜만 온 기사는 원문 시각으로 판정 — 어제 날짜는 살리고, 묵은 기사는 빼고, 못 찾으면 '시각 미확인'", async () => {
  // 09:00 회차: 지금 규칙이면 어제(12-12) 날짜 기사는 통째로 빠지고, 오늘 날짜는 시각 미확인으로 실린다.
  const w = { start: new Date("2026-12-12T09:00:00+09:00"), end: new Date("2026-12-13T09:00:00+09:00"), hours: 24 };
  const reply = JSON.stringify({
    categories: {
      ai: [
        { title: "어제 밤 기사", source: "A", date: "2026-12-12", publishedAt: null, summary: "s", link: "https://a.example/night", related: [] },
        { title: "오늘 날짜로 적힌 묵은 기사", source: "B", date: "2026-12-13", publishedAt: null, summary: "s", link: "https://b.example/old", related: [] },
        { title: "원문에 시각이 없는 기사", source: "C", date: "2026-12-13", publishedAt: null, summary: "s", link: "https://c.example/none", related: [] },
        { title: "어제 낮 기사(구간 밖)", source: "D", date: "2026-12-12", publishedAt: null, summary: "s", link: "https://d.example/noon", related: [] },
      ],
    },
    notes: null,
  });
  const stub = async () => reply;
  const restoreAgent = __setAgentQueryDepsForTest({ runClaude: stub, runCodex: stub, recordFallback: () => false, clearFallback: () => false });
  const restoreFetch = __setPageTimeFetchForTest(async (link) => {
    const pages: Record<string, string> = {
      "https://a.example/night": metaPage("2026-12-12T22:40:00+09:00"),
      "https://b.example/old": metaPage("2026-12-01T05:46:09+00:00"),
      "https://c.example/none": "<html></html>",
      "https://d.example/noon": metaPage("2026-12-12T08:10:00+09:00"),
    };
    return { ok: true, text: pages[link] };
  });
  let snap;
  try {
    snap = await curateNews("2026-12-13", { geekNews: [], window: w });
  } finally {
    restoreFetch();
    restoreAgent();
  }
  const items = snap.categories.find((c) => c.key === "ai")!.items;
  assert.deepEqual(
    items.map((i) => [i.title, i.publishedAt ?? null, !!i.timeApprox]),
    [
      ["어제 밤 기사", "2026-12-12T22:40:00+09:00", false],
      ["원문에 시각이 없는 기사", null, true],
    ]
  );
});
