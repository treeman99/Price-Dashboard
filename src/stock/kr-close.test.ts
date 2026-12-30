// 국내장이 열린 때 만든 브리핑은 직전 거래일의 정규장 종가를 쓰고 안내를 붙이며, 제때 도는 08:00·17:00 회차는 그대로인지.
//
// 시세는 2026-12-30 14:00 에 받은 네이버 응답이다(__fixtures__/kr-live.json — 코스피·삼성전자 일별, 삼성전자 30분봉).
// 마지막 날 12-30 은 장중 값이다. 모델은 스텁이고 메일은 보내지 않는다.
// ⚠️ DB_PATH 를 임시 디렉터리로 돌린 뒤 동적 import 한다.
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TZ = "Asia/Seoul";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-kr-close-"));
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
const { krClose } = await import("./kr-close.ts");
const { closeCaution, priorCloseNotice } = await import("../../shared/stock.ts");

/** [날짜, 종가, 거래량] / [날짜시각, 시, 고, 저, 종] */
type DayRow = [string, number, number];
type BarRow = [string, number, number, number, number];
const LIVE = JSON.parse(fs.readFileSync(new URL("./__fixtures__/kr-live.json", import.meta.url), "utf8")) as { kospi: DayRow[]; item: DayRow[]; bars: BarRow[] };

/** 응답에 더하거나 바꿀 줄. extraBars 는 관심 종목 조회부터는 watchBars 로 바뀐다. */
let extra: { day?: DayRow; index?: DayRow; bars?: BarRow[]; watchBars?: BarRow[] } = {};
let through = "";
let prompt = "";
const compact = (d: string) => d.replaceAll("-", "");
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname === "ac.stock.naver.com")
    return Response.json({ items: [{ code: "999998", name: "가상관심", typeName: "코스피", reutersCode: "999998", nationCode: "KOR", category: "stock" }] });
  const from = url.searchParams.get("startDateTime")?.slice(0, 8) ?? "";
  const keep = (d: string) => d.slice(0, 8) >= from && d.slice(0, 8) <= compact(through);
  if (url.pathname.endsWith("/minute30")) {
    const more = (url.pathname.includes("999998") ? extra.watchBars : undefined) ?? extra.bars ?? [];
    return Response.json([...LIVE.bars, ...more].filter(([d]) => keep(d)).map(([localDateTime, openPrice, highPrice, lowPrice, currentPrice]) => ({ localDateTime, openPrice, highPrice, lowPrice, currentPrice })));
  }
  if (!url.pathname.endsWith("/day")) return new Response("[]");
  const [rows, more] = url.pathname.includes("/index/") ? [LIVE.kospi, extra.index] : [LIVE.item, extra.day];
  const all = more ? [...rows.filter(([d]) => d !== more[0]), more] : rows;
  return Response.json(all.filter(([d]) => keep(d)).map(([localDate, closePrice, accumulatedTradingVolume]) => ({ localDate, closePrice, accumulatedTradingVolume })));
}) as typeof fetch;

const run = async (p: string) => {
  prompt = p;
  return JSON.stringify({
    indices: [], notes: null, positions: [],
    news: [{ title: "가상 기사", source: "가상일보", date: "2026-12-30", summary: "요약", link: null, bucket: "증시" }],
    analyses: [{ symbol: "999999", summary: "요약", rationale: "근거", risks: "위험" }],
    watchlist: [{ symbol: "999998", name: "가상관심", summary: "요약", rationale: "근거", risks: "위험" }],
  });
};
const restore = __setAgentQueryDepsForTest({ runClaude: run, runCodex: run, recordFallback: () => false, clearFallback: () => false });
const stock = repo.createStock({ market: "kr", symbol: "999999", name: "가상전자", quoteCode: "999999", exchange: "코스피", pinned: false });
mock.timers.enable({ apis: ["Date"], now: 0 });

after(() => {
  restore();
  globalThis.fetch = realFetch;
  mock.timers.reset();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function brief(at: string, last: string, opts: { slot?: string } & typeof extra = {}) {
  const { slot, ...more } = opts;
  mock.timers.setTime(Date.parse(`${at}:00+09:00`));
  through = last;
  extra = more;
  prompt = "";
  return refreshStock({ market: "kr", trigger: "test", notify: false, slot });
}

/** 그날 15:30 봉의 값(정규장 종가). */
const regular = (date: string) => LIVE.bars.find(([d]) => d === `${compact(date)}153000`)![1];
const indexClose = (date: string) => LIVE.kospi.find(([d]) => d === compact(date))![1];

type Snap = Awaited<ReturnType<typeof brief>>;
function assertBasis(s: Snap, date: string, prev: string) {
  assert.equal(s.source, "llm");
  const pct = (a: number, b: number) => ((a - b) / b) * 100;
  for (const i of s.indices) {
    assert.equal(i.value, indexClose(date));
    assert.equal(i.changePct, pct(indexClose(date), indexClose(prev)));
    assert.equal(i.history.length, 20);
  }
  assert.ok(s.indices.length);
  for (const a of [s.analyses[0], s.watchlist[0]]) {
    assert.equal(a.close, regular(date));
    assert.equal(a.changePct, pct(regular(date), regular(prev)));
    assert.equal(a.history.length, 20);
    assert.equal(a.history.at(-1)!.date, date);
    assert.ok(a.ma20 != null);
  }
}

test("★ 장중(직접 갱신 09:00·14:00·15:25, 보충된 08:00 회차 09:30·14:00): 직전 정규장 종가와 안내 한 줄", async () => {
  for (const [at, slot] of [["09:00", undefined], ["14:00", undefined], ["15:25", undefined], ["09:30", "08:00"], ["14:00", "08:00"]] as const) {
    const s = await brief(`2026-12-30T${at}`, "2026-12-30", { slot });
    assertBasis(s, "2026-12-29", "2026-12-28");
    const line = `국내장 거래 중(12-30 ${at} 기준) · 시세는 12-29 마감 값`;
    assert.equal(priorCloseNotice(s), line);
    assert.equal(buildStockEmailHtml(s).split(line).length, 2, "메일에 한 번");
    assert.match(prompt, /장중 점검[\s\S]*지금 열려 거래 중이다[\s\S]*전부 \*\*2026-12-29 마감 값\*\*/);
    assert.doesNotMatch(prompt, /아직 종가가 아니다|개장 전/);
    assert.equal(repo.getStockPoints(stock.id, 1)[0].date, "2026-12-29", "장중 값을 저장하지 않는다");
  }
});

test("★ 제때 도는 08:00 과 개장 전 갱신: 안내도 새 문안도 없다", async () => {
  for (const at of ["08:00", "08:50"]) {
    const s = await brief(`2026-12-30T${at}`, "2026-12-30");
    assertBasis(s, "2026-12-29", "2026-12-28");
    assert.ok(!("priorClose" in s));
    assert.match(prompt, /개장 전\(09:00 개장\) 프리뷰/);
  }
});

const FLAT: BarRow[] = [["20261230153000", 175000, 175000, 175000, 175000]];

test("★ 15:32: 종가가 확인되면 오늘 종가, 아니면 직전 종가와 '종가 확정 전'", async () => {
  const pending = await brief("2026-12-30T15:32", "2026-12-30");
  assertBasis(pending, "2026-12-29", "2026-12-28");
  assert.equal(priorCloseNotice(pending), "국내장 12-30 종가 확정 전(12-30 15:32 기준) · 시세는 12-29 마감 값");
  assert.doesNotMatch(prompt, /거래 중이다|이미 끝났고/);

  const done = await brief("2026-12-30T15:32", "2026-12-30", { bars: FLAT });
  assert.equal(done.analyses[0].close, 175000);
  assert.equal(done.indices[0].history.at(-1)!.date, "2026-12-30");
  assert.ok(!("priorClose" in done));
  assert.match(prompt, /한국장 마감 후 정리/);
});

test("15:32 에 오늘 종가를 쓰기로 했는데 관심 종목만 확인되지 않으면 주의 문구가 붙는다", async () => {
  const s = await brief("2026-12-30T15:32", "2026-12-30", { bars: FLAT, watchBars: [] });
  assert.equal(s.analyses[0].close, 175000);
  assert.match(closeCaution(s.watchlist[0].history)!, /정규장 종가를 확인하지 못해/);
});

test("★ 17:00·16:30: 오늘 정규장 종가이고 안내가 없다. 종가 확인에 실패하면 지금의 주의 문구 그대로다", async () => {
  for (const at of ["15:45", "16:30", "17:00"]) {
    const s = await brief(`2026-12-30T${at}`, "2026-12-30", { bars: FLAT });
    assert.equal(s.analyses[0].close, 175000);
    assert.equal(s.watchlist[0].history.at(-1)!.date, "2026-12-30");
    assert.ok(!("priorClose" in s));
    assert.match(prompt, /마감 후 정리\*\*다\. 오늘 2026-12-30 정규장은 15:30 에 이미 끝났고/);
  }
  const odd: BarRow[] = [["20261230153000", 175000, 175500, 175000, 175500]];
  const failed = await brief("2026-12-30T17:00", "2026-12-30", { bars: odd, day: ["20261230", 175500, 1] });
  assert.ok(!("priorClose" in failed));
  assert.match(closeCaution(failed.watchlist[0].history)!, /정규장 종가를 확인하지 못해/);
});

test("★ 새해 첫 거래일: 10:00 전에는 '거래 중'이라고 하지 않고 개장 전 문안을 쓴다", async () => {
  const day: DayRow = ["20270104", 176000, 10];
  const index: DayRow = ["20270104", 5200, 10];
  const early = await brief("2027-01-04T09:30", "2027-01-04", { day, index, bars: FLAT });
  assert.equal(early.analyses[0].history.at(-1)!.date, "2026-12-30");
  assert.equal(early.indices[0].history.at(-1)!.date, "2026-12-30");
  assert.ok(!("priorClose" in early));
  assert.match(prompt, /개장 전\(10:00 개장\) 프리뷰/);

  const open = await brief("2027-01-04T10:30", "2027-01-04", { day, index, bars: FLAT });
  assert.equal(open.analyses[0].close, 175000);
  assert.equal(priorCloseNotice(open), "국내장 거래 중(01-04 10:30 기준) · 시세는 12-30 마감 값");

  const morning = await brief("2027-01-04T08:00", "2027-01-04", { slot: "08:00", bars: FLAT });
  assert.ok(!("priorClose" in morning));
  assert.match(prompt, /개장 전\(10:00 개장\) 프리뷰/);

  const evening = await brief("2027-01-04T17:00", "2027-01-04", { day, index, bars: [...FLAT, ["20270104153000", 176000, 176000, 176000, 176000]] });
  assert.equal(evening.analyses[0].close, 176000);
  assert.match(prompt, /2027-01-04 정규장은 15:30 에 이미 끝났고/);
});

test("krClose — 수능일 10:00~16:30, 휴장일, 달력이 모르는 휴장", async () => {
  const at = (s: string) => krClose(new Date(`${s}:00+09:00`));
  const p = (date: string) => ({ date, close: 1, prevClose: null, changePct: null, volume: 1, currency: "KRW", closeBasis: "live" as const });
  const state = async (when: string, dates: string[]) => {
    const c = await at(when);
    c.settle(dates.map(p), 20);
    return c.prior();
  };
  const exam = ["2026-11-18", "2026-11-19"];
  assert.equal(await state("2026-11-19T09:30", exam), null);
  assert.deepEqual((await at("2026-11-19T08:00")).hours, { open: 1000, close: 1630 });
  assert.deepEqual((await at("2027-01-04T08:00")).hours, { open: 1000, close: 1530 });
  assert.deepEqual((await at("2027-01-05T08:00")).hours, { open: 900, close: 1530 });
  assert.equal((await state("2026-11-19T10:00", exam))?.trading, true);
  assert.equal((await state("2026-11-19T16:00", exam))?.trading, true);
  assert.equal((await state("2026-11-19T16:32", exam))?.trading, false);
  assert.equal(await state("2026-11-19T17:00", exam), null);
  // 휴장일·주말에는 뺄 것이 없다.
  assert.equal(await state("2026-12-31T14:00", ["2026-12-30"]), null);
  assert.equal(await state("2026-12-26T14:00", ["2026-12-24"]), null);
  // 정규장 시각인데 오늘 값이 없으면(임시 휴장, 첫 체결 전) '거래 중'이라고 하지 않는다.
  assert.equal((await state("2026-12-30T14:00", ["2026-12-29"]))?.trading, false);
});

test("★ 수능일 지시문은 10:00~16:30 을 쓴다", async () => {
  const at = async (time: string, bars?: BarRow[]) => {
    await brief(`2026-11-19T${time}`, "2026-11-19", { day: ["20261119", 170000, 1], index: ["20261119", 5000, 1], bars });
    return prompt;
  };
  assert.match(await at("08:00"), /개장 전\(10:00 개장\) 프리뷰/);
  assert.match(await at("14:00"), /정규장\(10:00~16:30\)은 \*\*지금 열려 거래 중이다/);
  const after = await at("17:00", [["20261119163000", 170000, 170000, 170000, 170000]]);
  assert.match(after, /정규장은 16:30 에 이미 끝났고/);
  assert.doesNotMatch(after, /15:30/);
});

test("보유 종목(화면·펄스)은 장중에도 현재가 그대로다", async () => {
  repo.createHolding({ market: "kr", symbol: "999999", name: "가상전자", quoteCode: "999999", exchange: "코스피", quantity: 1, avgPrice: 1, horizon: "long" } as Parameters<typeof repo.createHolding>[0]);
  mock.timers.setTime(Date.parse("2026-12-30T14:00:00+09:00"));
  through = "2026-12-30";
  extra = {};
  const [h] = await summarizeHoldings("kr");
  assert.equal(h.close, LIVE.item.at(-1)![1]);
});
