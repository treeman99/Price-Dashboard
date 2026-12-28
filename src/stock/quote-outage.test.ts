// 시세가 모두 실패한 회차: 모델을 부르지 않고 메일을 미루며, 30분 보충 점검이 다시 확인하고, 시세가 돌아오면 한 번만 보낸다.
//
// 네이버·Gmail 응답은 fetch 를 가로채 만든 가짜이고 모델도 스텁이다. 종목·가격은 모두 지어냈다.
// 수집은 refreshStock 을, 재시도는 스케줄러의 실제 보충 점검(checkStockCatchup)을 그대로 돌린다.
// ⚠️ DB_PATH 를 임시 디렉터리로 돌린 뒤 동적 import 한다.
import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StockMarket, StockSnapshot } from "../../shared/types.ts";

process.env.TZ = "Asia/Seoul";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-quote-outage-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
process.env.STOCK_FETCH_DELAY_MS = "0";
process.env.STOCK_KR_COLLECT_TIMES = "08:00,17:00";
process.env.STOCK_US_COLLECT_TIMES = "08:00,17:00";
process.env.SEC_USER_AGENT = "";

const { config } = await import("../config.ts");
const { __setStorePathForTest } = await import("../notify/google-auth.ts");
const { __setAlertStorePathForTest, __setIMessageSenderForTest } = await import("../notify/mailer.ts");
const { buildStockEmailHtml } = await import("../notify/stock-email.ts");
const { __setAgentQueryDepsForTest } = await import("../util/agent-query.ts");
const { closeDb } = await import("../db/index.ts");
const repo = await import("../db/repo.ts");
const { refreshStock, getStockSnapshot } = await import("./stock.ts");
const { isMarketClosed } = await import("./calendar.ts");
const { slotHandled } = await import("./notify-ledger.ts");
const { __testing } = await import("../scheduler/scheduler.ts");

// ── 가짜 외부 ──

type Rows = (dates: string[]) => unknown;
const ok: Rows = (dates) => dates.map((d, i) => ({ localDate: d.replaceAll("-", ""), closePrice: 1000 + i, accumulatedTradingVolume: 10 }));
/** 실패 모양. "throw" 는 접속 오류, 숫자는 HTTP 상태, 문자열은 본문 그대로. */
type Reply = Rows | "throw" | number | { body: string };
const FAILURES: Record<string, Reply> = {
  "접속 오류": "throw",
  "HTTP 500": 500,
  "HTTP 409": 409,
  "빈 배열": { body: "[]" },
  "빈 본문": { body: "" },
  "JSON 아님": { body: "<html>점검 중</html>" },
  "배열이 아닌 JSON": { body: '{"error":"x"}' },
  "모양이 다른 배열": { body: '[{"foo":1},{"foo":2}]' },
  "null 이 든 배열": { body: "[null]" },
  "날짜만 있고 종가가 없는 행": (dates) => dates.map((d) => ({ localDate: d.replaceAll("-", ""), closePrice: "" })),
};
const EMPTY = FAILURES["빈 배열"];

let item: Reply = ok;
let index: Reply = ok;
let indexFor: ((code: string) => Reply) | null = null;
/** 시세 시계열의 마지막 날. */
let lastDay = "";
let mails: string[] = [];
let modelRuns = 0;
/** 모델이 도는 도중에 부른다. */
let duringModel: () => void = () => {};
const FIRST = { kr: "KOSPI", us: ".DJI" };

/** end 까지의 평일 20개. */
function weekdays(end: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${end}T00:00:00Z`); out.length < 20; t -= 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6) out.unshift(d.toISOString().slice(0, 10));
  }
  return out;
}
function respond(r: Reply): Response {
  if (r === "throw") throw new TypeError("fetch failed");
  if (typeof r === "number") return new Response("오류", { status: r });
  if (typeof r === "function") return Response.json(r(weekdays(lastDay)));
  return new Response(r.body);
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url.startsWith("https://gmail.googleapis.com/")) {
    mails.push(url);
    return Response.json({ id: "x" });
  }
  const idx = /\/chart\/\w+\/index\/([^/]+)\/day/.exec(url);
  if (idx) return respond(indexFor ? indexFor(decodeURIComponent(idx[1])) : index);
  if (/\/chart\/\w+\/item\/[^/]+\/day/.test(url)) return respond(item);
  return new Response("[]");
}) as typeof fetch;

const run = async () => {
  modelRuns++;
  duringModel();
  return JSON.stringify({
    indices: [], analyses: [{ symbol: "990001", summary: "요약" }, { symbol: "ZZTEST", summary: "요약" }], watchlist: [], positions: [], notes: null,
    news: [{ title: "가상 기사", source: "가상일보", date: "2026-12-23", summary: "요약", link: null, bucket: "시황" }],
  });
};
const restore = __setAgentQueryDepsForTest({ runClaude: run, runCodex: run, recordFallback: () => false, clearFallback: () => false });
__setIMessageSenderForTest(async () => assert.fail("문자를 보내면 안 된다"));

after(() => {
  restore();
  globalThis.fetch = realFetch;
  mock.timers.reset();
  __setIMessageSenderForTest(null);
  __setAlertStorePathForTest(null);
  __setStorePathForTest(null);
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

repo.createStock({ market: "kr", symbol: "990001", name: "가상전자", quoteCode: "990001", exchange: "가상", pinned: true });
repo.createStock({ market: "us", symbol: "ZZTEST", name: "가상코퍼", quoteCode: "ZZTEST.O", exchange: "가상", pinned: true });
const oauth = path.join(tmpDir, "google-oauth.json");
fs.writeFileSync(oauth, JSON.stringify({
  refreshToken: "rt", accessToken: "at", expiresAt: Date.parse("2099-01-01"), email: "tester@example.com",
  needsReauth: false, lastError: null, lastSuccessAt: null,
}));
__setStorePathForTest(oauth);
__setAlertStorePathForTest(path.join(tmpDir, "mail-alert.json"));
Object.assign(config.notify, { email: true, gmailAddress: "tester@example.com", googleClientId: "id", googleClientSecret: "secret" });

/** 테스트마다 다른 주를 써서 앞 테스트의 스냅샷·원장이 섞이지 않게 한다. 국내·미국 휴장이 낀 주는 건너뛴다. */
let monday = "2026-01-05";
async function nextOpenWeek(): Promise<string> {
  for (;;) {
    monday = plus(monday, 7);
    const days = [-3, 0, 1, 2, 3, 4, 7].map((n) => plus(monday, n)); // 앞 금요일 ~ 다음 월요일
    const closed = await Promise.all(days.flatMap((d) => [isMarketClosed("kr", d), isMarketClosed("us", d)]));
    if (!closed.some((c) => c.closed)) return monday;
  }
}
let MON = "", TUE = "";
const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
beforeEach(async () => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: 0 });
  MON = await nextOpenWeek();
  TUE = plus(MON, 1);
  item = index = ok;
  indexFor = null;
  lastDay = "";
  mails = [];
  modelRuns = 0;
  duringModel = () => {};
});

const at = (day: string, time: string) => mock.timers.setTime(Date.parse(`${day}T${time}:00+09:00`));
async function brief(market: StockMarket, day: string, slot: string): Promise<StockSnapshot> {
  at(day, slot);
  lastDay = plus(day, -1);
  return refreshStock({ market, trigger: "schedule", notify: true, slot });
}
async function tick(market: StockMarket, day: string, time: string): Promise<void> {
  at(day, time);
  await __testing.checkStockCatchup(market);
}
function flags(market: StockMarket, day: string, slot: string) {
  const r = repo.getStockRun(day, market);
  const d = r?.detail as { notifiedBySlot?: Record<string, { email: boolean }> } | undefined;
  return { ok: r?.ok, email: d?.notifiedBySlot?.[slot]?.email };
}
const HELD = { ok: false, email: false };
const SENT = { ok: true, email: true };

// ── 전부 실패 ──

for (const [name, reply] of Object.entries(FAILURES)) {
  test(`★ 국내: 종목·지수가 모두 실패(${name})하면 메일을 미루고 펄스 구간을 적지 않는다`, async () => {
    item = index = reply;
    await brief("kr", TUE, "08:00");
    assert.equal(modelRuns, 0);
    assert.deepEqual(flags("kr", TUE, "08:00"), HELD);
    assert.equal(mails.length, 0);
    assert.equal(repo.getStockBriefing("kr", TUE, "08:00"), null);
  });
}

for (const [market, slot] of [["kr", "08:00"], ["kr", "17:00"], ["us", "08:00"], ["us", "17:00"]] as const) {
  test(`★ ${market} ${slot}: 시세가 돌아오면 보충 점검이 메일을 한 번만 보낸다`, async () => {
    // 앞 슬롯은 정상 발송해 두어 보충 대상이 이 슬롯뿐이게 한다.
    if (slot === "17:00") await brief(market, TUE, "08:00");
    mails = [];
    modelRuns = 0;
    item = index = EMPTY;
    await brief(market, TUE, slot);
    assert.deepEqual(flags(market, TUE, slot), HELD);

    const h = Number(slot.slice(0, 2));
    await tick(market, TUE, `${h}:30`.padStart(5, "0"));
    assert.deepEqual(flags(market, TUE, slot), HELD, "아직 실패면 계속 열어 둔다");
    assert.equal(mails.length, 0);
    assert.equal(modelRuns, 0, "시세가 없는 동안에는 모델을 부르지 않는다");

    item = index = ok;
    await tick(market, TUE, `${h + 1}:00`.padStart(5, "0"));
    assert.deepEqual(flags(market, TUE, slot), SENT);
    assert.equal(mails.length, 1);
    if (market === "kr") assert.ok(repo.getStockBriefing("kr", TUE, slot));

    await tick(market, TUE, `${h + 1}:30`);
    await tick(market, TUE, `${h + 2}:00`);
    assert.equal(mails.length, 1);
    assert.equal(modelRuns, 1, "보낸 뒤에는 모델도 다시 돌지 않는다");
  });
}

test("★ 미국 결산: 온종일 실패한 세션은 다음 아침(새 세션 없음)에 결산한다", async () => {
  const SAT = plus(MON, 5), SUN = plus(MON, 6);
  item = index = EMPTY;
  await brief("us", SAT, "08:00");
  assert.equal(mails.length, 0);
  item = index = ok;
  await brief("us", SUN, "08:00");
  assert.deepEqual(flags("us", SUN, "08:00"), SENT);
  assert.equal(mails.length, 1);
  await brief("us", plus(MON, 7), "08:00");
  assert.equal(mails.length, 1, "이미 결산한 세션은 다시 보내지 않는다");
});

/** 08:00 정시부터 until 전까지 하루를 흘린다. 정시 17:00 과 30분 점검(매시 10분·40분)을 실제 순서대로 부른다. */
async function runDay(market: StockMarket, day: string, until = "24:00", onTick: (time: string) => void = () => {}): Promise<number> {
  let ticks = 0;
  onTick("08:00");
  await brief(market, day, "08:00");
  for (let m = 8 * 60 + 10; m < 24 * 60; m += 30) {
    const time = `${String(Math.floor(m / 60)).padStart(2, "0")}:${m % 60}`;
    if (time >= until) break;
    onTick(time);
    if (m === 17 * 60 + 10) await brief(market, day, "17:00");
    await tick(market, day, time);
    ticks++;
  }
  return ticks;
}

for (const market of ["kr", "us"] as const) {
  test(`★ ${market}: 온종일 돌아오지 않으면 자정까지 30분마다 시세만 확인하고, 다음 날에는 전날 회차를 다시 하지 않는다`, async () => {
    item = index = EMPTY;
    let checks = 0;
    indexFor = (code) => {
      if (code === FIRST[market]) checks++;
      return EMPTY;
    };
    assert.equal(await runDay(market, TUE), 32);
    assert.equal(modelRuns, 0);
    assert.equal(mails.length, 0);
    assert.equal(checks, 2 + 32, "실패가 이어져도 간격이 벌어지지 않는다");
    for (const slot of ["08:00", "17:00"]) {
      assert.equal(flags(market, TUE, slot).ok, false);
      assert.notEqual(flags(market, TUE, slot).email, true);
      assert.equal(repo.getStockBriefing(market, TUE, slot), null);
    }
    await tick(market, plus(TUE, 1), "00:10");
    await tick(market, plus(TUE, 1), "07:40");
    assert.equal(modelRuns, 0);
    assert.equal(checks, 34);
  });

  test(`★ ${market}: 08:00 에 실패하고 낮에 돌아오면 두 회차가 모델 한 번, 메일 한 통씩이다`, async () => {
    await runDay(market, TUE, "24:00", (time) => void (item = index = time < "11:00" ? EMPTY : ok));
    assert.deepEqual(flags(market, TUE, "08:00"), SENT);
    assert.deepEqual(flags(market, TUE, "17:00"), SENT);
    assert.equal(mails.length, 2);
    assert.equal(modelRuns, 2);
  });

  test(`★ ${market}: 17:00 뒤에 돌아오면 08:00 메일이 먼저, 다음 점검에서 17:00 메일이 나간다`, async () => {
    item = index = EMPTY;
    await runDay(market, TUE, "19:00");
    assert.equal(modelRuns, 0);
    item = index = ok;
    await tick(market, TUE, "19:10");
    assert.equal(flags(market, TUE, "08:00").email, true);
    assert.notEqual(flags(market, TUE, "17:00").email, true);
    assert.equal(mails.length, 1);
    await tick(market, TUE, "19:40");
    assert.deepEqual(flags(market, TUE, "17:00"), SENT);
    await tick(market, TUE, "20:10");
    assert.equal(mails.length, 2);
    assert.equal(modelRuns, 2);
  });

  test(`★ ${market}: 건너뛴 회차는 직전 브리핑을 화면에 그대로 두고 빈 브리핑을 저장하지 않는다`, async () => {
    await brief(market, MON, "08:00");
    await brief(market, MON, "17:00");
    const before = JSON.stringify([getStockSnapshot(market), getStockSnapshot(market, "close"), getStockSnapshot(market, "preview")]);
    item = index = EMPTY;
    await brief(market, TUE, "08:00");
    await tick(market, TUE, "08:30");
    assert.equal(JSON.stringify([getStockSnapshot(market), getStockSnapshot(market, "close"), getStockSnapshot(market, "preview")]), before);
    assert.equal(getStockSnapshot(market)?.date, MON);
  });

  test(`${market}: 직접 누른 갱신은 시세가 모두 실패해도 모델을 돌려 화면을 바꾸고, 메일은 미룬다`, async () => {
    item = index = EMPTY;
    await brief(market, TUE, "08:00");
    at(TUE, "09:00");
    const s = await refreshStock({ market, trigger: "manual", notify: true });
    assert.equal(s.source, "llm");
    assert.equal(modelRuns, 1);
    assert.equal(getStockSnapshot(market)?.quoteOutage, true);
    assert.deepEqual(flags(market, TUE, "08:00"), HELD);
    assert.equal(mails.length, 0);

    await tick(market, TUE, "09:10");
    assert.equal(modelRuns, 1, "뒤따르는 자동 점검은 다시 모델을 부르지 않는다");
    item = index = ok;
    await tick(market, TUE, "09:40");
    assert.deepEqual(flags(market, TUE, "08:00"), SENT);
    assert.equal(mails.length, 1);
    assert.equal(getStockSnapshot(market)?.quoteOutage, undefined);
  });

  test(`${market}: 모델이 도는 사이 시세가 끊겨도 이미 받은 시세로 한 번 보낸다`, async () => {
    duringModel = () => void (item = index = EMPTY);
    await brief(market, TUE, "08:00");
    assert.deepEqual(flags(market, TUE, "08:00"), SENT);
    await tick(market, TUE, "08:30");
    assert.equal(mails.length, 1);
    assert.equal(modelRuns, 1);
  });

  test(`${market}: 직접 누른 갱신이 도는 사이 시세가 돌아오면 다음 점검이 새 시세로 한 번 보낸다`, async () => {
    item = index = EMPTY;
    duringModel = () => void (item = index = ok);
    at(TUE, "08:20");
    lastDay = plus(TUE, -1);
    await refreshStock({ market, trigger: "manual", notify: true });
    assert.equal(mails.length, 0, "빈 시세로 쓴 브리핑은 보내지 않는다");
    await tick(market, TUE, "08:30");
    assert.deepEqual(flags(market, TUE, "08:00"), SENT);
    assert.equal(mails.length, 1);
    assert.equal(modelRuns, 2);
  });
}

test("★ 17:00 만 실패하면 이미 보낸 08:00 기록을 지키고 08:00 메일을 다시 보내지 않는다", async () => {
  await brief("kr", TUE, "08:00");
  item = index = EMPTY;
  await brief("kr", TUE, "17:00");
  await tick("kr", TUE, "17:30");
  assert.equal(flags("kr", TUE, "08:00").email, true);
  assert.deepEqual(flags("kr", TUE, "17:00"), HELD);
  item = index = ok;
  await tick("kr", TUE, "18:00");
  await tick("kr", TUE, "18:30");
  assert.equal(mails.length, 2);
  assert.equal(modelRuns, 2);
});

test("★ 미뤄 둔 채 서비스를 다시 켜도 디스크와 DB 만으로 이어서 한 번 보낸다", async () => {
  item = index = EMPTY;
  await brief("kr", TUE, "08:00");
  // 메모리를 비운 새 프로세스를 흉내 낸다: 쿼리를 붙이면 stock.ts 가 빈 메모리로 새로 로드된다.
  const fresh = (await import(`./stock.ts?restart=${TUE}`)) as typeof import("./stock.ts");
  assert.notEqual(fresh.refreshStock, refreshStock);
  assert.equal(fresh.snapshotForSlot("kr", TUE, "08:00"), null, "건너뛴 회차가 저장된 브리핑으로 보이면 안 된다");
  assert.equal(slotHandled(TUE, "kr", "08:00"), false);
  at(TUE, "08:40");
  await fresh.refreshStock({ market: "kr", trigger: "catchup", notify: true, slot: "08:00" });
  assert.equal(modelRuns, 0);
  item = index = ok;
  at(TUE, "09:10");
  await fresh.refreshStock({ market: "kr", trigger: "catchup", notify: true, slot: "08:00" });
  assert.deepEqual(flags("kr", TUE, "08:00"), SENT);
  assert.equal(mails.length, 1);
  assert.equal(modelRuns, 1);
  assert.equal(slotHandled(TUE, "kr", "08:00"), true);
});

test("★ 장애 로그는 점검이 찾는 문구와 모델을 건너뛴 사실을 한 줄에 남긴다", async () => {
  const lines: string[] = [];
  const spy = mock.method(console, "warn", (...a: unknown[]) => void lines.push(a.join(" ")));
  try {
    item = index = EMPTY;
    await brief("kr", TUE, "08:00");
  } finally {
    spy.mock.restore();
  }
  assert.equal(lines.filter((l) => l.includes("전면 장애 의심 [kr]") && l.includes("모델 실행·알림 생략")).length, 1);
});

// ── 바뀌면 안 되는 회차 ──

const SLOTS = [["kr", "08:00"], ["kr", "17:00"], ["us", "08:00"], ["us", "17:00"]] as const;
for (const [market, slot] of SLOTS) {
  const cases: Record<string, () => void> = {
    "정상": () => {},
    "지수만 실패": () => void (index = EMPTY),
    "종목만 실패": () => void (item = EMPTY),
    "지수 하나만 성공하고 종목은 실패": () => {
      item = EMPTY;
      indexFor = (code) => (code === FIRST[market] ? ok : EMPTY);
    },
    "지수의 마지막 값만 비고 종목은 실패": () => {
      item = EMPTY;
      index = (dates) => (ok(dates) as { closePrice: unknown }[]).map((r, i) => (i === dates.length - 1 ? { ...r, closePrice: "" } : r));
    },
  };
  for (const [name, set] of Object.entries(cases)) {
    test(`${market} ${slot} ${name}: 예전처럼 바로 한 번 보낸다`, async () => {
      set();
      const s = await brief(market, TUE, slot);
      assert.equal(s.source, "llm");
      assert.deepEqual(flags(market, TUE, slot), SENT);
      assert.equal(mails.length, 1);
      assert.equal(s.quoteOutage, undefined);
      if (market === "kr") assert.ok(repo.getStockBriefing("kr", TUE, slot));
    });
  }
}

test("휴장일은 시세가 모두 실패해도 장애가 아니다: 메일 없이 슬롯을 닫고 모델을 부르지 않는다", async () => {
  const SUN = plus(MON, -1);
  item = index = EMPTY;
  for (const [market, slot] of [["kr", "08:00"], ["kr", "17:00"], ["us", "17:00"]] as const) {
    assert.equal((await brief(market, SUN, slot)).source, "holiday");
    assert.deepEqual(flags(market, SUN, slot), SENT); // 닫힘 표시일 뿐 발송이 아니다
  }
  await tick("kr", SUN, "20:00");
  assert.equal(mails.length, 0);
  assert.equal(modelRuns, 0);
});

test("미국 실증 휴장: 지수는 오는데 그 세션이 없으면 예전처럼 휴장으로 닫는다", async () => {
  item = EMPTY;
  at(TUE, "08:00");
  lastDay = plus(MON, -3);
  const s = await refreshStock({ market: "us", trigger: "schedule", notify: true, slot: "08:00" });
  assert.equal(s.source, "holiday");
  assert.equal(modelRuns, 0);
});

test("빈 지수를 보여 주는 방식은 그대로다: 이름은 남고 값은 비어 있다", async () => {
  index = EMPTY;
  const s = await brief("kr", TUE, "08:00");
  assert.deepEqual(s.indices.map((i) => [i.name, i.value, i.history.length]), [["코스피", null, 0], ["코스닥", null, 0]]);
  assert.match(buildStockEmailHtml(s), /코스피/);
  assert.equal(getStockSnapshot("kr")?.indices.length, 2);
});
