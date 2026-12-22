import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { groupMinuteRows, settleRegularCloses, type RawMinuteRow } from "./regular-close.ts";
import { fetchHistory } from "./quote.ts";
import { closeCaution } from "../../shared/stock.ts";
import { config } from "../config.ts";

// 네이버 실제 응답(2026-12-22 저녁). 일별 값은 애프터마켓 끝 가격, 15:30 봉은 정규장 종가다.
const fx = JSON.parse(
  fs.readFileSync(new URL("./__fixtures__/krx-after-market-005380.json", import.meta.url), "utf8")
) as {
  day: Array<{ localDate: string; closePrice: number; accumulatedTradingVolume: number }>;
  minute30: Array<RawMinuteRow & { localDateTime: string }>;
};
const kst = (s: string) => new Date(`${s}:00+09:00`);
const NONE = new Map<string, number>();
const bars = (date: string, rows: Array<[string, number, number, number, number]>) =>
  groupMinuteRows(
    rows.map(([hm, openPrice, highPrice, lowPrice, currentPrice]) => ({
      localDateTime: `${date.replaceAll("-", "")}${hm}00`,
      openPrice,
      highPrice,
      lowPrice,
      currentPrice,
    }))
  );

/** fetch 를 실제 응답으로 갈아끼우고 fetchHistory 를 끝까지 돌린다. */
async function history(now: string, opts: { minuteFails?: boolean; stored?: Map<string, number> } = {}) {
  const original = globalThis.fetch;
  const delay = config.stockFetchDelayMs;
  config.stockFetchDelayMs = 0;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    if (url.includes("/minute30?"))
      return opts.minuteFails ? new Response("", { status: 500 }) : Response.json(fx.minute30);
    return Response.json(fx.day);
  }) as typeof fetch;
  try {
    const points = await fetchHistory("005380", "kr", 20, { now: kst(now), stored: opts.stored });
    return { points, urls };
  } finally {
    globalThis.fetch = original;
    config.stockFetchDelayMs = delay;
  }
}

test("17:00 브리핑: 오늘·전날 모두 정규장 종가 — 현대차 316,000원 +0.64%", async () => {
  const { points } = await history("2026-12-22T17:00");
  const last = points.at(-1)!;
  assert.equal(last.date, "2026-12-22");
  assert.equal(last.close, 316000);
  assert.equal(last.prevClose, 314000);
  assert.equal(last.changePct!.toFixed(2), "0.64");
  assert.equal(last.closeBasis, "regular");
  assert.equal(points.at(-2)!.changePct!.toFixed(2), "15.23");
  assert.equal(closeCaution(points), null);
});

test("08:00 브리핑: 오늘 점은 버리고 전날 정규장 종가로 끝난다", async () => {
  const { points } = await history("2026-12-22T08:00");
  assert.equal(points.at(-1)!.date, "2026-12-21");
  assert.equal(points.at(-1)!.close, 314000);
});

test("장중: 오늘은 현재가 그대로, 등락률 분모는 전날 정규장 종가", async () => {
  const { points } = await history("2026-12-22T10:30");
  const last = points.at(-1)!;
  assert.equal(last.close, 312000);
  assert.equal(last.prevClose, 314000);
  assert.equal(last.closeBasis, "live");
  assert.equal(closeCaution(points), null);
});

test("분봉 실패: 값은 남기되 정규장 종가가 아니라고 표시한다", async () => {
  const { points } = await history("2026-12-22T17:00", { minuteFails: true });
  assert.equal(points.at(-1)!.close, 312000);
  assert.equal(points.at(-1)!.closeBasis, "extended");
  assert.match(closeCaution(points)!, /정규장 종가를 확인하지 못해/);
});

test("분봉 실패여도 저장해 둔 정규장 종가가 있으면 그 날짜는 되살린다", async () => {
  const stored = new Map([["2026-12-21", 314000]]);
  const { points } = await history("2026-12-22T10:30", { minuteFails: true, stored });
  assert.equal(points.at(-1)!.prevClose, 314000);
  assert.equal(closeCaution(points), null);
});

test("미국 종목은 분봉을 부르지 않고 closeBasis 도 붙이지 않는다", async () => {
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => (urls.push(url), Response.json(fx.day))) as typeof fetch;
  try {
    const points = await fetchHistory("AAPL.O", "us", 5);
    assert.equal(urls.length, 1);
    assert.equal(points.at(-1)!.closeBasis, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

test("마감 직후 15:30 봉이 아직 없으면 종가로 단정하지 않는다", () => {
  const b = bars("2026-12-22", [["1500", 314500, 315000, 314000, 314500]]);
  const day = [{ date: "2026-12-22", close: 314500, volume: 10 }];
  assert.equal(settleRegularCloses(day, b, NONE, kst("2026-12-22T15:32"))[0].closeBasis, "live");
  // 충분히 지났는데도 없으면 단일가 체결이 없던 종목 — 정규장 마지막 체결가가 종가다.
  const late = settleRegularCloses([{ ...day[0], close: 313000 }], b, NONE, kst("2026-12-22T17:00"))[0];
  assert.deepEqual([late.close, late.closeBasis], [314500, "regular"]);
});

test("수능일(16:30 마감): 16:30 봉을 쓰고 15:30 봉을 종가로 오인하지 않는다", () => {
  const b = bars("2026-11-19", [
    ["1000", 100, 101, 99, 100],
    ["1530", 105, 107, 104, 106],
    ["1630", 108, 108, 108, 108],
    ["1700", 109, 111, 109, 110],
  ]);
  const day = [{ date: "2026-11-19", close: 110, volume: 10 }];
  assert.equal(settleRegularCloses(day, b, NONE, kst("2026-11-19T17:00"))[0].close, 108);
  assert.equal(settleRegularCloses(day, b, NONE, kst("2026-11-19T16:00"))[0].closeBasis, "live");
});

test("새해 첫 거래일(10:00 개장·15:30 마감)은 15:30 종가를 쓴다", () => {
  const b = bars("2027-01-04", [
    ["1000", 100, 101, 99, 100],
    ["1530", 105, 105, 105, 105],
    ["1600", 106, 107, 104, 106],
    ["1630", 106, 106, 106, 106],
  ]);
  const day = [{ date: "2027-01-04", close: 106, volume: 10 }];
  assert.equal(settleRegularCloses(day, b, NONE, kst("2027-01-04T17:00"))[0].close, 105);
});

test("액면분할 뒤 저장 종가가 수정주가와 어긋나면 얹지 않고 표시한다", () => {
  const day = [{ date: "2026-12-10", close: 55000, volume: 10 }];
  const out = settleRegularCloses(day, new Map(), new Map([["2026-12-10", 275000]]), kst("2026-12-22T17:00"))[0];
  assert.deepEqual([out.close, out.closeBasis], [55000, "extended"]);
});

test("거래정지로 거래량 0 인 날과 애프터마켓 개설 전 날짜는 일별 값이 종가다", () => {
  const out = settleRegularCloses(
    [
      { date: "2026-09-11", close: 382500, volume: 10 },
      { date: "2026-12-21", close: 1000, volume: 0 },
    ],
    new Map(),
    NONE,
    kst("2026-12-22T17:00")
  );
  assert.deepEqual(out.map((p) => p.closeBasis), ["regular", "regular"]);
});
