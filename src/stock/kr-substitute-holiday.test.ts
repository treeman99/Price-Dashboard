// 노동절·제헌절 대체 휴장일(2027-05-03·07-19)에는 모델도 메일도 없고, 앞 주말 화면이 그 다음 거래일을 가리키는지.
// 네이버 응답은 가짜이고 종목은 지어냈다. DB_PATH 를 임시 디렉터리로 돌린 뒤 동적 import 한다.
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TZ = "Asia/Seoul";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-kr-substitute-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
process.env.STOCK_FETCH_DELAY_MS = "0";
process.env.STOCK_KR_COLLECT_TIMES = "08:00,17:00";
process.env.STOCK_US_COLLECT_TIMES = "08:00,17:00";

const { config } = await import("../config.ts");
const { __setAgentQueryDepsForTest } = await import("../util/agent-query.ts");
const { closeDb } = await import("../db/index.ts");
const repo = await import("../db/repo.ts");
const { refreshStock } = await import("./stock.ts");
const { slotHandled } = await import("./notify-ledger.ts");
const { __testing } = await import("../scheduler/scheduler.ts");

let modelRuns = 0;
let otherCalls: string[] = [];
const run = async () => {
  modelRuns++;
  return "{}";
};
const restore = __setAgentQueryDepsForTest({ runClaude: run, runCodex: run, recordFallback: () => false, clearFallback: () => false });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (!new URL(url).hostname.endsWith("stock.naver.com")) otherCalls.push(url);
  return Response.json([{ localDate: "20270430", closePrice: 1000, accumulatedTradingVolume: 10 }]);
}) as typeof fetch;
Object.assign(config.notify, { email: true, gmailAddress: "tester@example.com", googleClientId: "id", googleClientSecret: "secret" });
repo.createStock({ market: "kr", symbol: "990001", name: "가상전자", quoteCode: "990001", exchange: "가상", pinned: true });
mock.timers.enable({ apis: ["Date"], now: 0 });

after(() => {
  restore();
  globalThis.fetch = realFetch;
  mock.timers.reset();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const at = (day: string, time: string) => mock.timers.setTime(Date.parse(`${day}T${time}:00+09:00`));

for (const [sat, sun, closed, next, reason] of [
  ["2027-05-01", "2027-05-02", "2027-05-03", "2027-05-04", "노동절 대체공휴일"],
  ["2027-07-17", "2027-07-18", "2027-07-19", "2027-07-20", "제헌절 대체공휴일"],
]) {
  test(`★ ${closed}(${reason}): 두 회차 모두 휴장으로 접고, 앞 주말의 다음 거래일은 ${next}`, async () => {
    modelRuns = 0;
    otherCalls = [];
    for (const day of [sat, sun, closed]) {
      for (const slot of ["08:00", "17:00"]) {
        at(day, slot);
        const s = await refreshStock({ market: "kr", trigger: "schedule", notify: true, slot });
        assert.equal(s.source, "holiday");
        assert.equal(s.closedReason, day === closed ? reason : "주말");
        assert.equal(s.sessionDate, next);
        assert.ok(slotHandled(day, "kr", slot), "회차가 닫혀야 30분 보충 점검이 다시 돌지 않는다");
      }
      at(day, "17:30");
      await __testing.checkStockCatchup("kr");
    }
    assert.equal(modelRuns, 0);
    assert.deepEqual(otherCalls, [], "메일을 보내면 안 된다");

    at(next, "08:00");
    await refreshStock({ market: "kr", trigger: "schedule", notify: false, slot: "08:00" });
    assert.ok(modelRuns > 0, "다음 거래일에는 정상으로 돈다");
  });
}
