import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StockPoint } from "../../shared/types.ts";

// config 가 DB_PATH 를 import 시점에 읽으므로 임시 경로를 먼저 정하고 동적으로 불러온다.
process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "regular-close-")), "test.db");
const repo = await import("./repo.ts");

test("정규장 종가로 확인된 행만 regularCloses 로 돌려주고 closeBasis 가 왕복한다", () => {
  const stock = repo.createStock({ market: "kr", symbol: "005380", name: "현대차", quoteCode: "005380", exchange: "코스피" });
  const p = (date: string, close: number, closeBasis?: StockPoint["closeBasis"]): StockPoint => ({
    date, close, prevClose: null, changePct: null, volume: 1, currency: "KRW", closeBasis,
  });
  repo.upsertStockPoints(
    stock.id,
    [p("2026-12-18", 274500), p("2026-12-21", 314000, "regular"), p("2026-12-22", 312000, "extended")],
    "naver"
  );
  assert.deepEqual([...repo.regularCloses(stock.id)], [["2026-12-21", 314000]]);
  assert.deepEqual(repo.getStockPoints(stock.id, 5).map((x) => x.closeBasis), [undefined, "regular", "extended"]);
});
