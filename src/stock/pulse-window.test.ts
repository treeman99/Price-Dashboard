// 국내 브리핑의 펄스 구간(직전 브리핑 이후)과 분량 정리. 종목·소식은 모두 지어낸 것이다.
//
// 구간 판정은 refreshStock 을 끝까지 돌려 **모델이 받은 프롬프트**로 검사한다 — 휴장·실패·수동 회차가 실제로 원장을 어떻게
// 건드리는지가 이 기능의 핵심이라 함수만 떼어 보면 놓친다.
// ⚠️ DB_PATH 를 임시 디렉터리로 돌린 뒤 동적 import 한다. 모델 호출·네트워크는 전부 스텁이다.
import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PulseAlertRecord, PulseImpact, StockMarket } from "../../shared/types.ts";

process.env.TZ = "Asia/Seoul";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-pulse-window-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
process.env.STOCK_FETCH_DELAY_MS = "0";

const { __setAgentQueryDepsForTest } = await import("../util/agent-query.ts");
const { db } = await import("../db/index.ts");
const repo = await import("../db/repo.ts");
const { refreshStock } = await import("./stock.ts");
const w = await import("./pulse-window.ts");

const HELD = "990001";
const reply = (news: unknown[]) => JSON.stringify({ indices: [], news, analyses: [], watchlist: [], positions: [], notes: null });
const FULL = reply([{ title: "가상 기사", source: "가상일보", date: "2026-12-24", summary: "요약", link: null, bucket: "시황" }]);
const EMPTY = reply([]);

let prompts: string[] = [];
let answer = FULL;
/** 모델이 글을 쓰는 동안 일어나는 일. */
let during: () => void = () => {};
const run = async (prompt: string): Promise<string> => {
  prompts.push(prompt);
  during();
  return answer;
};
const restore = __setAgentQueryDepsForTest({ runClaude: run, runCodex: run, recordFallback: () => false, clearFallback: () => false });
const realFetch = globalThis.fetch;
// 국내 지수에는 값을 준다 — 시세가 하나도 없으면 전면 장애라 성공한 회차로 적히지 않는다(quote-outage.test.ts).
globalThis.fetch = (async (url: unknown) =>
  new Response(String(url).includes("/chart/domestic/index/") ? '[{"localDate":"20250102","closePrice":1000}]' : "[]")) as typeof fetch;

after(() => {
  restore();
  globalThis.fetch = realFetch;
  mock.timers.reset();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  mock.timers.reset();
  answer = FULL;
  during = () => {};
  for (const t of ["stock_pulse_alerts", "stock_briefings", "stock_runs", "stock_holdings"]) db().exec(`DELETE FROM ${t}`);
  hold("kr", HELD, "가상전자");
  mock.timers.enable({ apis: ["Date"], now: 0 });
});

function hold(market: StockMarket, symbol: string, name: string): void {
  repo.createHolding({ market, symbol, name, quoteCode: symbol, exchange: "가상", quantity: 1, avgPrice: 1000 });
}

const at = (kst: string) => mock.timers.setTime(new Date(`${kst.replace(" ", "T")}:00+09:00`).getTime());

function impact(headline: string, over: Partial<PulseImpact> = {}): PulseImpact {
  return {
    symbol: HELD, market: "kr", name: "가상전자", direction: "neutral", severity: "info", headline,
    rationale: "근거", risks: "위험", sources: [], trigger: "company", ...over,
  };
}
function pulse(kst: string, headline: string, over: Partial<PulseImpact> = {}): void {
  at(kst);
  const i = impact(headline, over);
  repo.insertPulseAlert({ fingerprint: `${i.symbol ?? "MACRO"}:${headline}`, date: kst.slice(0, 10), slot: kst.slice(11), impact: i, status: "below" });
}
const macro = (kst: string, headline: string) => pulse(kst, headline, { symbol: null, market: null, trigger: "macro" });

/** 브리핑 한 회차. 모델이 받은 첫 프롬프트를 돌려준다(휴장이면 null). */
async function brief(kst: string, slot = kst.slice(11), market: StockMarket = "kr"): Promise<string | null> {
  at(kst);
  prompts = [];
  await refreshStock({ market, trigger: "test", notify: true, slot: slot === "수동" ? undefined : slot });
  return prompts[0] ?? null;
}
const has = (p: string | null, ...xs: string[]) => xs.forEach((x) => assert.ok(p?.includes(x), `있어야 함: ${x}`));
const hasNot = (p: string | null, ...xs: string[]) => xs.forEach((x) => assert.ok(p && !p.includes(x), `없어야 함: ${x}`));

test("평일 08:00·17:00: 직전 회차 이후 것만, 빠짐도 겹침도 없이 읽는다", async () => {
  await brief("2026-12-22 17:00");
  pulse("2026-12-22 20:00", "밤소식");
  const am = await brief("2026-12-23 08:00");
  has(am, "[12-22 20:00 KST] 밤소식", "직전 브리핑(12-22 17:00) 이후 실시간 취합에서 잡힌 것");
  hasNot(am, "지난 24시간 실시간 취합");
  pulse("2026-12-23 11:00", "낮소식");
  const pm = await brief("2026-12-23 17:00");
  has(pm, "낮소식", "직전 브리핑(12-23 08:00) 이후");
  hasNot(pm, "밤소식");
});

test("브리핑이 도는 사이에 기록된 펄스는 다음 브리핑에 한 번만 실린다", async () => {
  await brief("2026-12-22 17:00");
  during = () => pulse("2026-12-23 08:05", "작성중소식");
  hasNot(await brief("2026-12-23 08:00"), "작성중소식");
  during = () => {};
  has(await brief("2026-12-23 17:00"), "작성중소식");
  hasNot(await brief("2026-12-24 08:00"), "작성중소식");
});

test("★ 주말·성탄 연휴: 사이에 낀 휴장 회차는 직전 브리핑이 아니다(12-24 17:00 → 12-28 08:00)", async () => {
  await brief("2026-12-24 17:00");
  pulse("2026-12-24 19:00", "연휴첫날");
  for (const d of ["2026-12-25", "2026-12-26", "2026-12-27"])
    for (const t of ["08:00", "17:00"]) assert.equal(await brief(`${d} ${t}`), null, "휴장이면 모델을 부르지 않는다");
  macro("2026-12-25 05:01", "거시연휴");
  pulse("2026-12-27 21:00", "연휴끝날");
  const p = await brief("2026-12-28 08:00");
  has(p, "직전 브리핑(12-24 17:00) 이후", "연휴첫날", "연휴끝날", "[12-25 05:01 KST] 거시연휴");
});

test("주말 뒤 월요일", async () => {
  await brief("2026-12-18 17:00");
  pulse("2026-12-19 02:00", "토요새벽");
  await brief("2026-12-19 08:00");
  await brief("2026-12-20 17:00");
  has(await brief("2026-12-21 08:00"), "토요새벽");
});

test("5일 넘는 연휴(2025 추석: 10-02 목 17:00 → 10-10 금 08:00, 7일 반)", async () => {
  await brief("2025-10-02 17:00");
  pulse("2025-10-02 18:00", "추석앞소식");
  for (const d of ["03", "04", "05", "06", "07", "08", "09"]) assert.equal(await brief(`2025-10-${d} 08:00`), null);
  has(await brief("2025-10-10 08:00"), "추석앞소식", "직전 브리핑(10-02 17:00) 이후");
});

test("실패한 회차는 직전 브리핑이 아니다 — 같은 날 앞 회차의 경계도 남아 있다", async () => {
  await brief("2026-12-23 08:00");
  pulse("2026-12-23 10:00", "실패전소식");
  answer = EMPTY;
  assert.ok(await brief("2026-12-23 17:00"));
  assert.equal(repo.getStockRun("2026-12-23", "kr")?.ok, false);
  answer = FULL;
  has(await brief("2026-12-24 08:00"), "실패전소식", "직전 브리핑(12-23 08:00) 이후");
});

test("같은 회차를 다시 돌려도 제 몫을 다시 읽고, 발송이 끝난 회차의 수동 갱신은 경계를 옮기지 않는다", async () => {
  await brief("2026-12-22 17:00");
  pulse("2026-12-22 22:00", "아침몫");
  await brief("2026-12-23 08:00");
  pulse("2026-12-23 10:00", "오전소식");
  has(await brief("2026-12-23 12:00", "수동"), "아침몫", "오전소식"); // 수동 → 08:00 회차에 귀속
  const pm = await brief("2026-12-23 17:00");
  has(pm, "오전소식");
  hasNot(pm, "아침몫");
});

test("첫 회차 전의 수동 갱신은 발송본이 아니므로 08:00 이 같은 구간을 다시 읽는다", async () => {
  await brief("2026-12-22 17:00");
  pulse("2026-12-22 22:00", "밤소식");
  has(await brief("2026-12-23 07:00", "수동"), "밤소식");
  has(await brief("2026-12-23 08:00"), "밤소식");
});

test("발송이 늦게 성공한 회차는 그때 읽은 데까지로 경계를 옮긴다", () => {
  const win = (to: string) => ({ from: "2026-12-22T08:00:00.000Z", to, basis: "briefing" as const });
  const first = "2026-12-22T23:00:00.000Z";
  const retry = "2026-12-22T23:30:00.000Z";
  w.recordBriefing("kr", "2026-12-23", "08:00", win(first), false);
  w.recordBriefing("kr", "2026-12-23", "08:00", win(retry), true);
  assert.equal(repo.previousStockBriefing("kr", "2026-12-23", "17:00"), retry);
  w.recordBriefing("kr", "2026-12-23", "08:00", win("2026-12-23T03:00:00.000Z"), false);
  assert.equal(repo.previousStockBriefing("kr", "2026-12-23", "17:00"), retry);
  assert.equal(repo.previousStockBriefing("kr", "2026-12-23", "08:00"), null, "자기 자신은 직전이 아니다");
});

test("회차 기록이 없던 때의 원장: 휴장·실패·수동뿐인 날을 건너뛰고 마지막 성공 회차를 찾는다", () => {
  const day = (kst: string, ok: boolean, detail: unknown) => {
    at(kst);
    repo.startStockRun(kst.slice(0, 10), "kr");
    repo.finishStockRun(kst.slice(0, 10), "kr", ok, detail);
  };
  const slots = { "17:00": { email: true, imessage: true } };
  day("2026-12-22 17:00", true, { source: "llm", notifiedBySlot: slots });
  day("2026-12-23 07:00", true, { source: "llm", notifiedBySlot: { manual: { email: false, imessage: false } } });
  day("2026-12-24 17:00", false, { error: "실패", notifiedBySlot: slots });
  day("2026-12-25 17:00", true, { closed: true, notifiedBySlot: slots });
  const r = w.resolvePulseWindow("kr", "2026-12-28", "08:00", new Date("2026-12-28T08:00:00+09:00"));
  assert.deepEqual([r.basis, r.from], ["run", "2026-12-22T08:00:00.000Z"]);
});

test("직전 브리핑을 모르거나 기록이 미래면 7일을 읽는다 — 조용히 0건이 되지 않는다", async () => {
  pulse("2026-12-24 19:00", "모름소식");
  has(await brief("2026-12-28 08:00"), "모름소식");
  repo.saveStockBriefing({ market: "kr", date: "2026-12-28", slot: "08:00", pulseFrom: "x", pulseTo: "2030-01-01T00:00:00.000Z" });
  const r = w.resolvePulseWindow("kr", "2026-12-28", "17:00", new Date("2026-12-28T17:00:00+09:00"));
  assert.deepEqual([r.basis, r.from], ["unknown", "2026-12-21T08:00:00.000Z"]);
});

test("거시·섹터 펄스는 종목과 섞이지 않고 따로 묶인다", async () => {
  await brief("2026-12-22 17:00");
  pulse("2026-12-22 20:00", "종목소식");
  macro("2026-12-22 21:00", "거시소식");
  const p = (await brief("2026-12-23 08:00"))!;
  const block = p.slice(p.indexOf("[거시·섹터 실시간 취합]"), p.indexOf("작성 지침:\n- indices"));
  has(block, "- [P1] [12-22 21:00 KST] 거시소식", "그대로 옮기지 말고");
  hasNot(block, "종목소식");
  hasNot(p.replace(block, ""), "거시소식");
});

test("거시만 있으면 종목은 '특이사항 없음', 둘 다 없으면 거시 블록이 없다", async () => {
  await brief("2026-12-22 17:00");
  macro("2026-12-22 21:00", "거시소식");
  has(await brief("2026-12-23 08:00"), "직전 브리핑(12-22 17:00) 이후 실시간 취합: 특이사항 없음", "거시소식");
  const p = await brief("2026-12-23 17:00");
  has(p, "실시간 취합: 특이사항 없음");
  hasNot(p, "거시·섹터 실시간 취합");
});

test("★ 미국 브리핑의 구간은 그대로다: 24시간 창·8건·종목 펄스만, 회차도 적지 않는다", async () => {
  hold("us", "ZZTEST", "가상코퍼");
  const us = { symbol: "ZZTEST", market: "us" as const };
  pulse("2026-12-21 10:00", "이틀전소식", us);
  for (let h = 1; h <= 9; h++) pulse(`2026-12-23 0${h}:00`, `미국${h}번소식`, us);
  macro("2026-12-23 09:30", "거시소식");
  const p = await brief("2026-12-23 17:00", "17:00", "us");
  // 시각은 국내와 같은 한국 시각 표기다(12-25 부터, 그 전에는 UTC 시:분).
  has(p, "지난 24시간 실시간 취합에서 잡힌 것:\n    - [12-23 09:00 KST] 미국9번소식\n", "    - [12-23 02:00 KST] 미국2번소식\n", "지난 24시간 취합 내용을");
  hasNot(p, "이틀전소식", "미국1번소식", "거시", "직전 브리핑(", "줄임(");
  assert.equal(repo.previousStockBriefing("us", "2099-01-01", "08:00"), null);
});

test("펄스 시각은 국내·미국 모두 한국 시각으로 적는다: 자정 앞뒤와 날짜가 다른 경우", async () => {
  hold("us", "ZZTEST", "가상코퍼");
  const us = { symbol: "ZZTEST", market: "us" as const };
  await brief("2026-12-22 17:00");
  for (const [m, over] of [["국내", {}], ["미국", us]] as const) {
    pulse("2026-12-22 23:59", `${m}자정전`, over);
    pulse("2026-12-23 00:01", `${m}자정뒤`, over);
    pulse("2026-12-23 06:30", `${m}아침`, over); // UTC 로는 아직 12-22 다
  }
  for (const [m, p] of [["국내", await brief("2026-12-23 08:00")], ["미국", await brief("2026-12-23 08:00", "08:00", "us")]] as const) {
    has(p, `[12-22 23:59 KST] ${m}자정전`, `[12-23 00:01 KST] ${m}자정뒤`, `[12-23 06:30 KST] ${m}아침`);
    hasNot(p, "[14:59]", "[15:01]", "[21:30]");
  }
});

// ── 분량 정리 ──

let id = 0;
const rec = (hour: number, headline: string, over: Partial<PulseImpact> = {}): PulseAlertRecord => ({
  id: ++id, fingerprint: `X:${id}`, date: "2026-12-25", slot: "08:00", impact: impact(headline, over), status: "below",
  createdAt: new Date(Date.UTC(2026, 11, 24, hour)).toISOString(), sentAt: null,
});
/** 최신 순. */
const distinct = (n: number) => Array.from({ length: n }, (_, i) => rec(100 - i, `사건${i} 내용${i}`));

test("상한 이하면 같은 소식이라도 합치지 않는다(평일 내용이 줄지 않는다)", () => {
  const same = Array.from({ length: 8 }, (_, i) => rec(20 - i, "가상전자 공급 계약 발표"));
  assert.equal(w.pulseNoteLines(same, 8).length, 8);
  assert.deepEqual(w.pulseNoteLines([], 8), []);
});

test("몰린 펄스: 상한까지 남기고 오래된 '중요'와 최신을 지키며 줄인 건수를 적는다", () => {
  const list = [...distinct(19), rec(1, "오래된중요 발표", { severity: "important" })];
  const lines = w.pulseNoteLines(list, 8);
  assert.equal(lines.length, 9);
  assert.match(lines[0], /사건0 /);
  assert.match(lines[7], /오래된중요/);
  assert.equal(lines[8], "※ 전체 20건을 8줄로 줄임(중요도·최신순에서 밀린 12건은 생략)");
});

test("'중요'가 상한을 넘게 쌓여도 최신 3건은 남는다", () => {
  const old = Array.from({ length: 12 }, (_, i) => rec(40 - i, `중요사건${i} 발표${i}`, { severity: "important" }));
  const lines = w.pulseNoteLines([...distinct(3), ...old], 8);
  for (const i of [0, 1, 2]) assert.ok(lines.some((l) => l.includes(`사건${i} 내용${i}`)));
  assert.equal(lines.filter((l) => l.includes("중요사건")).length, 5);
});

test("반복된 사건은 최신 문장 하나로 합치고, 방향이 바뀐 소식은 따로 둔다", () => {
  const rep = Array.from({ length: 9 }, (_, i) => rec(30 - i, "가상전자 대형 공급 계약 협상", { direction: "positive" }));
  const lines = w.pulseNoteLines([rec(31, "가상전자 대형 공급 계약 결렬", { direction: "negative" }), ...rep], 8);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /결렬$/);
  assert.match(lines[1], /^\[12-25 15:00 KST\] .*협상 \(같은 소식 9건, 처음 12-25 07:00\)$/);
  assert.equal(lines[2], "※ 전체 10건을 2줄로 줄임(같은 소식 8건은 합침)");
});

test("거시 묶음 상한은 10이고, 평일 최대였던 5건은 그대로 실린다", () => {
  assert.equal(w.pulseNoteLines(distinct(5), w.MACRO_PULSE_NOTES).length, 5);
  assert.equal(w.pulseNoteLines(distinct(40), w.MACRO_PULSE_NOTES).length, 11);
});

test("거시 묶음의 이름표 Pn 은 그 줄의 펄스를 가리킨다 — 상한을 넘어 합치거나 생략해도", () => {
  const few = w.labeledPulseNotes(distinct(3), 10);
  assert.deepEqual(few.lines.map((l) => l.slice(0, 5)), ["[P1] ", "[P2] ", "[P3] "]);
  assert.deepEqual(few.lines.map((l) => l.slice(5)), w.pulseNoteLines(distinct(3), 10));
  const many = w.labeledPulseNotes(distinct(40), 10);
  assert.equal(many.pulses.length, 10);
  assert.equal(many.lines.length, 11);
  assert.match(many.lines[10], /^※ 전체 40건/);
  many.pulses.forEach((p, i) => assert.ok(many.lines[i].startsWith(`[P${i + 1}] `) && many.lines[i].includes(p.impact.headline)));
});
