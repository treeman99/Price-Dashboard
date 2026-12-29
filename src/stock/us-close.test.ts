// 뉴욕장이 열린 밤에 만든 브리핑은 직전 마감 값을 쓰고 안내를 붙이며, 제때 도는 08:00·17:00 회차는 그대로인지.
//
// 시세는 저장해 둔 네이버 일별 응답이다(__fixtures__/us-day.json — S&P 500·애플, [날짜, 종가, 거래량]).
// 마지막 줄 2026-12-29 는 뉴욕장이 열린 때 받은 장중 값이다. 모델은 스텁이고 메일은 보내지 않는다.
// ⚠️ DB_PATH 를 임시 디렉터리로 돌린 뒤 동적 import 한다.
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TZ = "Asia/Seoul";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-us-close-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
process.env.STOCK_FETCH_DELAY_MS = "0";
process.env.STOCK_KR_COLLECT_TIMES = "08:00,17:00";
process.env.STOCK_US_COLLECT_TIMES = "08:00,17:00";
process.env.SEC_USER_AGENT = "";

const { buildStockEmailHtml } = await import("../notify/stock-email.ts");
const { __setAgentQueryDepsForTest } = await import("../util/agent-query.ts");
const { closeDb } = await import("../db/index.ts");
const repo = await import("../db/repo.ts");
const { refreshStock } = await import("./stock.ts");
const { summarizeHoldings } = await import("./holdings.ts");
const { nyseSession } = await import("./calendar.ts");
const { priorCloseNotice, movingAverage } = await import("../../shared/stock.ts");

type Row = [string, number, number];
const DAY = JSON.parse(fs.readFileSync(new URL("./__fixtures__/us-day.json", import.meta.url), "utf8")) as Record<"inx" | "aapl", Row[]>;
const compact = (d: string) => d.replaceAll("-", "");

/** 응답에 실린 마지막 거래일(YYYY-MM-DD). */
let through = "";
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname === "ac.stock.naver.com") {
    return Response.json({ items: [{ code: "ZZTW", name: "가상관심", typeName: "가상", reutersCode: "ZZTW.O", nationCode: "USA", category: "stock" }] });
  }
  if (!url.pathname.endsWith("/day")) return new Response("[]");
  const from = url.searchParams.get("startDateTime")!.slice(0, 8);
  const to = url.searchParams.get("endDateTime")!.slice(0, 8);
  const rows = DAY[url.pathname.includes("/index/") ? "inx" : "aapl"].filter(([d]) => d >= from && d <= to && d <= compact(through));
  return Response.json(rows.map(([localDate, closePrice, accumulatedTradingVolume]) => ({ localDate, closePrice, accumulatedTradingVolume })));
}) as typeof fetch;

let prompt = "";
const run = async (p: string) => {
  prompt = p;
  return JSON.stringify({
    indices: [], notes: null, positions: [],
    news: [{ title: "가상 기사", source: "가상일보", date: "2026-12-23", summary: "요약", link: null, bucket: "금리·통화" }],
    analyses: [{ symbol: "ZZTEST", summary: "요약", rationale: "근거", risks: "위험" }],
    watchlist: [{ symbol: "ZZTW", name: "가상관심", summary: "요약", rationale: "근거", risks: "위험" }],
  });
};
const restore = __setAgentQueryDepsForTest({ runClaude: run, runCodex: run, recordFallback: () => false, clearFallback: () => false });
const stock = repo.createStock({ market: "us", symbol: "ZZTEST", name: "가상전자", quoteCode: "ZZTEST.O", exchange: "가상", pinned: false });
mock.timers.enable({ apis: ["Date"], now: 0 });

after(() => {
  restore();
  globalThis.fetch = realFetch;
  mock.timers.reset();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** at(한국시간)에 브리핑을 만든다. 응답에는 last 까지의 줄이 있다. */
async function brief(at: string, last: string, slot?: string) {
  mock.timers.setTime(Date.parse(`${at}:00+09:00`));
  through = last;
  prompt = "";
  return refreshStock({ market: "us", trigger: "test", notify: false, slot });
}

/** 저장된 응답에서 바로 셈한 값. */
function expected(key: "inx" | "aapl", date: string) {
  const i = DAY[key].findIndex(([d]) => d === compact(date));
  const closes = DAY[key].slice(0, i + 1).map(([, c]) => c);
  const avg = (n: number) => closes.slice(-n).reduce((a, b) => a + b, 0) / n;
  const pct = (back: number) => ((closes.at(-1)! - closes.at(-1 - back)!) / closes.at(-1 - back)!) * 100;
  return { close: closes.at(-1)!, changePct: pct(1), weekChangePct: pct(5), ma5: avg(5), ma20: avg(20) };
}
const pick = (a: { close: number | null; changePct: number | null; weekChangePct: number | null; ma5: number | null; ma20: number | null }) =>
  ({ close: a.close, changePct: a.changePct, weekChangePct: a.weekChangePct, ma5: a.ma5, ma20: a.ma20 });

type Snap = Awaited<ReturnType<typeof brief>>;
function assertCloses(s: Snap, date: string) {
  const inx = expected("inx", date);
  assert.equal(s.source, "llm");
  assert.equal(s.indices.length, 3);
  for (const i of s.indices) {
    assert.equal(i.value, inx.close);
    assert.equal(i.changePct, inx.changePct);
    assert.equal(i.history.length, 20);
    assert.equal(i.history.at(-1)!.date, date);
  }
  assert.deepEqual(pick(s.analyses[0]), expected("aapl", date), "등록 종목");
  assert.deepEqual(pick(s.watchlist[0]), expected("aapl", date), "관심 종목");
  assert.equal(s.analyses[0].history.length, 20);
  assert.equal(s.analyses[0].history.at(-1)!.date, date);
}

// 이미 결산한 거래일은 다시 만들지 않으므로 아래 회차들은 날짜 순서로 돈다.

test("밤에 늦게 만든 결산(08:00 회차)은 결산 문안에 장중 숫자 금지만 더한다", async () => {
  const s = await brief("2026-07-10T22:40", "2026-07-10", "08:00");
  assertCloses(s, "2026-07-09");
  assert.match(prompt, /의 마감 결산\*\*이다[\s\S]*종가나 마감 결과로 쓰지 마라/);
});

// ── 제때 도는 회차 ──

for (const [name, at, slot, last] of [
  ["여름 08:00", "2026-07-15T08:00", "08:00", "2026-07-14"],
  ["여름 17:00", "2026-07-15T17:00", "17:00", "2026-07-14"],
  ["휴장 다음 날 17:00", "2026-11-27T17:00", "17:00", "2026-11-25"],
  ["반장 다음 날 08:00", "2026-11-28T08:00", "08:00", "2026-11-27"],
  ["성탄절 전날 반장 뒤 08:00", "2026-12-25T08:00", "08:00", "2026-12-24"],
  ["연휴 뒤 월요일 17:00", "2026-12-28T17:00", "17:00", "2026-12-24"],
  ["겨울 08:00", "2026-12-29T08:00", "08:00", "2026-12-28"],
  ["겨울 17:00", "2026-12-29T17:00", "17:00", "2026-12-28"],
] as const) {
  test(`★ ${name}: 직전 마감 값 그대로이고 안내도 새 문안도 없다`, async () => {
    const s = await brief(at, last, slot);
    assertCloses(s, last);
    assert.ok(!("priorClose" in s), "스냅샷에 새 칸이 없다");
    assert.equal(priorCloseNotice(s), null);
    assert.doesNotMatch(prompt, /거래 중이다|확정 값으로 반영|장중"이라고/);
    if (slot === "17:00") assert.match(prompt, /\(오늘 밤 열릴 뉴욕 세션 — 아직 개장 전이다\)[\s\S]*⛔ 이 세션은 \*\*아직 열리지 않았다\.\*\*/);
    else assert.match(prompt, /\(이미 마감된 뉴욕 세션\)[\s\S]*내용이 하루 두 번 반복된다\.\n\n⛔ \*\*도구는/);
  });
}

// ── 뉴욕장이 열린 밤 ──

test("★ 23:40(보충된 17:00 회차): 장중 값을 빼고 직전 마감 값과 안내를 싣는다", async () => {
  const live = DAY.aapl.at(-1)![1];
  assert.notEqual(live, expected("aapl", "2026-12-28").close, "자료의 마지막 줄은 장중 값이다");
  const s = await brief("2026-12-29T23:40", "2026-12-29", "17:00");
  assertCloses(s, "2026-12-28");
  assert.deepEqual(s.priorClose, { asOf: "2026-12-28", session: "2026-12-29", trading: true, at: "2026-12-29 23:40" });
  const line = "뉴욕장 거래 중(12-29 23:40 기준) · 시세는 12-28 마감 값";
  assert.equal(priorCloseNotice(s), line);
  assert.equal(buildStockEmailHtml(s).split(line).length, 2, "메일에 한 번");
  assert.match(prompt, /지금 열려 거래 중이다/);
  assert.match(prompt, /전부 \*\*2026-12-28 마감 값\*\*/);
  assert.doesNotMatch(prompt, /이 세션은 \*\*아직 열리지|아직 개장 전|오늘 밤\(한국시간\) 열릴/);
  // 장중 값이 그날 종가로 저장되지 않는다.
  assert.equal(repo.getStockPoints(stock.id, 1)[0].date, "2026-12-28");
});

test("★ 새벽 직접 갱신(혼합): 직전 마감 값이고 지시문이 '오늘 밤 개장 프리뷰'라고 하지 않는다", async () => {
  const s = await brief("2026-12-30T01:10", "2026-12-29");
  assert.equal(s.role, "both");
  assert.equal(s.sessionDate, "2026-12-28");
  assertCloses(s, "2026-12-28");
  assert.equal(priorCloseNotice(s), "뉴욕장 거래 중(12-30 01:10 기준) · 시세는 12-28 마감 값");
  assert.doesNotMatch(prompt, /오늘 밤 개장 프리뷰|어젯밤 뉴욕 종가/);
});

test("여름에는 22:30 부터 거래 중이다", async () => {
  const s = await brief("2026-07-15T22:40", "2026-07-15", "17:00");
  assertCloses(s, "2026-07-14");
  assert.equal(s.priorClose?.trading, true);
});

test("★ 반장이 끝난 뒤(13:00~16:00 뉴욕)에는 '거래 중'이라고 쓰지 않는다", async () => {
  const s = await brief("2026-12-25T04:00", "2026-12-24");
  // 12-25 는 휴장이라 휴장 화면이다 — 지수는 확정된 마지막 거래일 값이다.
  assert.equal(s.closed, true);
  assert.equal(s.indices[0].history.at(-1)!.date, "2026-12-23");
  // 추수감사절 다음 날 반장은 한국 토요일 새벽이라 역시 휴장 화면이다. 안내 문구는 직접 확인한다.
  const notice = priorCloseNotice({ priorClose: { asOf: "2026-12-23", session: "2026-12-24", trading: false, at: "2026-12-25 04:00" } });
  assert.equal(notice, "뉴욕장 12-24 종가 확정 전(12-25 04:00 기준) · 시세는 12-23 마감 값");
});

test("개장 직전에 시작해 첫 값이 섞이면 빼되 '거래 중'이라고 쓰지 않는다", async () => {
  const s = await brief("2026-12-29T23:29", "2026-12-29", "17:00");
  assertCloses(s, "2026-12-28");
  assert.equal(s.priorClose?.trading, false);
  assert.doesNotMatch(prompt, /지금 열려 거래 중/);
});

test("nyseSession — 정규장·반장·휴장·서머타임", async () => {
  const open = async (at: string) => (await nyseSession(new Date(`${at}:00+09:00`))).open;
  for (const [at, want] of [
    ["2026-12-29T23:29", false], ["2026-12-29T23:30", true], ["2026-12-30T05:59", true], ["2026-12-30T06:00", false],
    ["2026-07-15T22:29", false], ["2026-07-15T22:30", true], ["2026-07-16T04:59", true], ["2026-07-16T05:00", false],
    ["2026-12-25T02:59", true], ["2026-12-25T03:00", false], // 성탄절 전날 13:00 마감
    ["2026-11-28T02:59", true], ["2026-11-28T03:00", false], // 추수감사절 다음 날
    ["2025-07-04T01:59", true], ["2025-07-04T02:00", false], // 독립기념일 전날
    ["2026-12-25T23:40", false], ["2026-12-26T23:40", false], // 성탄절, 토요일
  ] as const) assert.equal(await open(at), want, at);
});

// ── 바뀌면 안 되는 곳 ──

test("보유 종목(화면·펄스)은 장중에도 현재가 그대로다", async () => {
  repo.createHolding({ market: "us", symbol: "ZZTEST", name: "가상전자", quoteCode: "ZZTEST.O", exchange: "가상", quantity: 1, avgPrice: 1, horizon: "long" } as Parameters<typeof repo.createHolding>[0]);
  mock.timers.setTime(Date.parse("2026-12-29T23:40:00+09:00"));
  through = "2026-12-29";
  const [h] = await summarizeHoldings("us");
  assert.equal(h.close, DAY.aapl.at(-1)![1]);
  assert.ok(movingAverage(h.history, 20) != null);
});
