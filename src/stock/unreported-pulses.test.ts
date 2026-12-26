// '뉴스에 없는 거시 펄스' 칸. 나라·기관·기사는 모두 지어낸 것이다.
import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PulseAlertRecord, PulseImpact, PulseSource } from "../../shared/types.ts";

process.env.TZ = "Asia/Seoul";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-unreported-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
process.env.STOCK_FETCH_DELAY_MS = "0";

const { __setAgentQueryDepsForTest } = await import("../util/agent-query.ts");
const { db } = await import("../db/index.ts");
const repo = await import("../db/repo.ts");
const { refreshStock, getStockSnapshot } = await import("./stock.ts");
const { PULSE_REDACTED } = await import("./pulse-prompt.ts");
const { isReportedBy, pickUnreportedPulses } = await import("./unreported-pulses.ts");

const DAY = "2026-12-23";
const SRC: PulseSource = { title: "기사", origin: "가상통신", url: "https://example.com/a", publishedAt: null };
let id = 0;
/** kst = "HH:mm" 이면 브리핑 당일. */
function rec(kst: string, headline: string, over: Partial<PulseImpact> = {}, issue = `issue${++id}`): PulseAlertRecord {
  const when = kst.length > 5 ? kst : `${DAY} ${kst}`;
  return {
    id: ++id, fingerprint: `MACRO:${issue}`, date: DAY, slot: kst.slice(-5), status: "below", sentAt: null,
    createdAt: new Date(`${when.replace(" ", "T")}:00+09:00`).toISOString(),
    impact: {
      symbol: null, market: null, name: "거시", direction: "neutral", severity: "info", headline,
      rationale: "예시국 정부가 새 조치를 내놨다. 두 번째 문장이다.", risks: "위험", sources: [SRC], trigger: "macro", ...over,
    },
  };
}
const news = (title: string, summary = "") => ({ title, summary });
const pick = (list: PulseAlertRecord[], n: { title: string; summary: string }[] = []) => pickUnreportedPulses(list, n, DAY);
const heads = (list: PulseAlertRecord[], n: { title: string; summary: string }[] = []) => pick(list, n)?.items.map((p) => p.headline) ?? [];

const MINERAL = "예시국, 가상 광물 수출 허가제 도입 검토";
const RATE = "예시은행, 기준금리 0.25%포인트 인상";
const PORT = "가상항만 노조, 내년 1월 총파업 예고";
const STRAIT = "모의해협 통항 전면 재개";

test("0건이면 칸이 없다", () => assert.equal(pick([]), null));

test("1~3건은 모두 싣고 남은 건수는 0이다", () => {
  const all = [rec("15:01", MINERAL), rec("12:01", RATE), rec("09:01", PORT)];
  for (const n of [1, 2, 3]) {
    const p = pick(all.slice(0, n));
    assert.equal(p?.items.length, n);
    assert.equal(p?.more, 0);
  }
});

test("4건 이상이면 중요한 것, 그다음 최신 순으로 3건만 싣고 나머지는 건수로 적는다", () => {
  const p = pick([rec("15:01", MINERAL), rec("14:01", RATE), rec("12:01", PORT), rec("09:01", STRAIT, { severity: "important" })]);
  assert.deepEqual(p?.items.map((x) => x.headline), [STRAIT, MINERAL, RATE]);
  assert.equal(p?.more, 1);
});

test("모두 뉴스에 실렸으면 칸이 없다 — 말이 조금 달라도, 요약 속 한 문장이어도", () => {
  const n = [
    news("예시국 가상 광물 수출에 허가제 도입 검토", "업계는 영향을 따져 보고 있다."),
    news("아시아 증시 혼조", "모의지수는 내렸다. 예시은행은 기준금리를 0.25%포인트 인상했다."),
  ];
  assert.equal(pick([rec("15:01", MINERAL), rec("12:01", RATE)], n), null);
});

test("동사 활용, 뉴스가 생략한 날짜와 조건절은 다른 소식으로 보지 않는다", () => {
  assert.ok(isReportedBy("예시국 당국, 가나전자·다라반도체 소집해 장비 재고 점검",
    news("예시국, 반도체 기업 소집…대비태세 점검", "예시국 위원회가 가나전자와 다라반도체를 불러 장비 재고를 보고받았다.")));
  const truce = "예시국·모의국 무역휴전 내년 7월 10일까지 6개월 연장 발표";
  assert.ok(isReportedBy(truce, news("예시국·모의국 무역휴전 연장에 아시아 증시 반등", "반도체주가 올랐다.")));
  assert.ok(isReportedBy(truce, news("예시국·모의국 무역휴전 연장에 증시 반등", "11월 물가 상승률은 3.4%였다.")));
  assert.ok(!isReportedBy(truce, news("예시국·모의국 무역휴전 3개월 연장에 증시 반등")));
  assert.ok(!isReportedBy(truce, news("예시국·모의국 무역휴전 연장에 증시 반등", "이번 연장은 3개월이다.")));
  assert.ok(!isReportedBy(truce, news("예시국·모의국 무역휴전 종료에 증시 하락")));
  const ban = "예시국, 반도체 통제법 확정 시 가상 광물 수출 전면 금지 검토";
  assert.ok(isReportedBy(ban, news("남은 광물 불씨", "예시국이 가상 광물 수출 전면 금지를 검토하는 것으로 알려졌다.")));
  assert.ok(!isReportedBy(ban, news("예시국, 가상 광물 수출 허가제 검토")));
});

test("★ 주제만 같고 사실이 다르면 싣는다", () => {
  // 지표값이 다름(지난달 수치)
  assert.ok(!isReportedBy("예시국 11월 소비자물가 3.8% 상승", news("예시국 11월 소비자물가 3.1% 상승")));
  // 주어가 다름: 상원 통과 기사가 하원을 언급만 함
  const senate = news("예시 상원, 반도체 수출통제법 통과…하원으로", "예시 상원이 반도체 수출통제법을 통과시켰다. 하원도 처리할 것으로 보인다.");
  assert.ok(isReportedBy("예시 상원, 반도체 수출통제법 통과", senate));
  assert.ok(!isReportedBy("하원, 대중 반도체 수출통제법 통과", senate));
  // 새 사실이 더해짐
  assert.ok(!isReportedBy("홍길동 \"반도체 통제법, 대규모 무역전쟁 부를 수도\"", news("홍길동, 반도체 통제법 서명 여부에 즉답 피해")));
  // 결말이 뒤집힘(어느 쪽이 펄스든)
  const sign = "홍길동 대통령, 대중 첨단 반도체 장비 수출통제법 서명";
  assert.ok(isReportedBy(sign, news(sign)));
  assert.ok(!isReportedBy(`${sign} 거부`, news(sign)));
  assert.ok(!isReportedBy(sign, news(`${sign} 거부`)));
  // 견줄 낱말이 없음
  assert.ok(!isReportedBy("", news("아무 기사")));
});

test("같은 사건이 반복되면 최신 하나만 싣고, 중요도는 가장 높던 것을 따른다", () => {
  const p = pick([
    rec("15:01", STRAIT),
    rec("14:01", "가상항만 노조 총파업 예고에 물류 차질 우려", {}, "port-union-strike-january"),
    rec("12:01", RATE),
    rec("10:01", PORT, { severity: "important" }, "port-union-strike-january"),
  ]);
  assert.deepEqual(p?.items.map((x) => x.headline), ["가상항만 노조 총파업 예고에 물류 차질 우려", STRAIT, RATE]);
  assert.equal(p?.more, 0);
});

test("★ 뒤집힌 소식은 최신 것만 싣고, 앞 소식만 뉴스에 실렸어도 최신 것은 나온다", () => {
  const list = [
    rec("15:01", "홍길동 \"수출통제법 거부권 행사할 것\"", { direction: "positive" }, "bill-chip-export-hong-veto"),
    rec("09:01", "홍길동 \"수출통제법 서명할 것\"", { direction: "negative" }, "bill-chip-export-hong-sign"),
  ];
  assert.deepEqual(heads(list), ["홍길동 \"수출통제법 거부권 행사할 것\""]);
  assert.deepEqual(heads(list, [news("홍길동 \"수출통제법 서명할 것\"")]), ["홍길동 \"수출통제법 거부권 행사할 것\""]);
});

test("이슈 키가 없는 펄스끼리는 지문만으로 합치지 않는다", () => {
  assert.equal(pick([rec("15:01", MINERAL, {}, "unknown"), rec("12:01", RATE, {}, "unknown")])?.items.length, 2);
});

test("제목이 가려진 펄스는 싣지 않고 건수에도 넣지 않는다. 설명만 가려졌으면 제목은 싣는다", () => {
  assert.equal(pick([rec("15:01", PULSE_REDACTED)]), null);
  assert.equal(pick([rec("15:01", MINERAL, { rationale: PULSE_REDACTED })])?.items[0].summary, "");
});

test("링크가 없거나 경유 주소·위험한 주소뿐이면 링크 없이 싣는다. 쓸 수 있는 다음 출처가 있으면 그것을 쓴다", () => {
  const of = (...urls: (string | null)[]) =>
    pick([rec("15:01", MINERAL, { sources: urls.map((url, i) => ({ ...SRC, url, origin: `매체${i}` })) })])!.items[0];
  const grounding = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc";
  assert.deepEqual([of().link, of().source], [null, ""]);
  assert.deepEqual([of(null).link, of(null).source], [null, "매체0"]);
  assert.equal(of("javascript:alert(1)").link, null);
  assert.equal(of(grounding).link, null);
  assert.deepEqual([of(grounding, "https://example.com/b").link, of(grounding, "https://example.com/b").source], ["https://example.com/b", "매체1"]);
  assert.equal(of("https://www.google.com/url?q=https://example.com/c").link, "https://example.com/c");
});

test("시각은 한국 시각이고 날짜가 다를 때만 날짜를 붙인다(자정 앞뒤)", () => {
  const at = (kst: string) => pick([rec(kst, MINERAL)])!.items[0].at;
  assert.equal(at("00:01"), "00:01");
  assert.equal(at("2026-12-22 23:59"), "12-22 23:59");
});

test("설명은 저장된 근거의 첫 내용 문장이다 — 보도 사실만 적은 문장은 건너뛴다", () => {
  const of = (rationale: string) => pick([rec("15:01", MINERAL, { rationale })])!.items[0].summary;
  assert.equal(of("가상통신이 23일 15:58에 보도했다. 예시국이 허가제를 검토한다. 끝."), "예시국이 허가제를 검토한다.");
  assert.equal(of("이미 알린 광물 건에 더해진 사실이다. 시행은 7월이다."), "시행은 7월이다.");
  assert.equal(of("가상통신은 예시국이 S.6088 법을 통과시켰다고 보도했다. 다음."), "가상통신은 예시국이 S.6088 법을 통과시켰다고 보도했다.");
  assert.equal(of("가상통신이 보도했다."), "가상통신이 보도했다.");
  assert.equal(of("가".repeat(300)).length, 200);
});

// ── 브리핑 끝까지 ──

let answer: string;
const run = async () => answer;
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
const reply = (...titles: string[]) =>
  JSON.stringify({
    indices: [], analyses: [], watchlist: [], positions: [], notes: null,
    news: titles.map((title) => ({ title, source: "가상일보", date: DAY, summary: "요약", link: null, bucket: "수급" })),
  });

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: 0 });
  for (const t of ["stock_pulse_alerts", "stock_briefings", "stock_runs"]) db().exec(`DELETE FROM ${t}`);
  answer = reply("가상 기사");
});
const at = (kst: string) => mock.timers.setTime(new Date(`${kst.replace(" ", "T")}:00+09:00`).getTime());
function store(kst: string, r: PulseAlertRecord): void {
  at(kst);
  repo.insertPulseAlert({ fingerprint: r.fingerprint, date: kst.slice(0, 10), slot: kst.slice(11), impact: r.impact, status: "below" });
}
async function brief(kst: string, market: "kr" | "us" = "kr") {
  at(kst);
  return refreshStock({ market, trigger: "test", notify: false, slot: kst.slice(11) });
}

test("국내 브리핑: 뉴스에 없는 것만 저장 파일에 남고, 이미 읽은 펄스는 다음 회차에 다시 나오지 않는다", async () => {
  store(`${DAY} 07:01`, rec("07:01", MINERAL));
  store(`${DAY} 07:02`, rec("07:02", RATE));
  answer = reply("예시은행, 기준금리 0.25%포인트 인상");
  const s = await brief(`${DAY} 08:00`);
  assert.deepEqual(s.unreportedPulses?.items.map((p) => p.headline), [MINERAL]);
  assert.deepEqual(getStockSnapshot("kr")?.unreportedPulses, s.unreportedPulses);
  assert.ok(!("unreportedPulses" in (await brief(`${DAY} 17:00`))));
});

test("종목 펄스는 이 칸에 넣지 않는다", async () => {
  store(`${DAY} 07:01`, rec("07:01", "가상전자 공급 계약", { symbol: "990001", market: "kr", trigger: "company" }));
  assert.ok(!("unreportedPulses" in (await brief(`${DAY} 08:00`))));
});

test("★ 미국 브리핑에는 칸이 없다", async () => {
  store(`${DAY} 16:01`, rec("16:01", MINERAL));
  const s = await brief(`${DAY} 17:00`, "us");
  assert.equal(s.source, "llm");
  assert.ok(!("unreportedPulses" in s));
});

test("휴장과 실패 회차에는 칸이 없다", async () => {
  store("2026-12-25 07:01", rec("07:01", MINERAL));
  const closed = await brief("2026-12-25 08:00");
  assert.equal(closed.source, "holiday");
  assert.ok(!("unreportedPulses" in closed));
  // 뉴스 0건 = 실패. 앞서 성공한 브리핑이 화면에 남고, 못 쓴 펄스는 다음 성공 회차에 나온다.
  store("2026-12-28 07:01", rec("07:01", RATE));
  answer = reply();
  assert.ok(!(await brief("2026-12-28 08:00")).unreportedPulses);
  answer = reply("가상 기사");
  assert.deepEqual((await brief("2026-12-28 17:00")).unreportedPulses?.items.map((p) => p.headline), [RATE, MINERAL]);
});

test("★ 칸을 만들다 오류가 나도 브리핑은 성공으로 끝난다", async () => {
  store(`${DAY} 07:01`, rec("07:01", MINERAL));
  // 근거가 문자열이 아닌 손상된 기록.
  db().exec(`UPDATE stock_pulse_alerts SET impact_json = json_set(impact_json, '$.rationale', 7)`);
  const s = await brief(`${DAY} 08:00`);
  assert.equal(s.source, "llm");
  assert.equal(s.news.length, 1);
  assert.ok(!("unreportedPulses" in s));
  assert.ok(repo.getStockBriefing("kr", DAY, "08:00"));
});

test("제목이 근거의 첫 문장으로 바뀐 펄스는 설명에 같은 문장을 되풀이하지 않는다", () => {
  const first = "예시국 정부가 가상 광물 수출 허가제를 검토한다고 밝혔다.";
  const next = "시행 시기는 정해지지 않았다.";
  assert.equal(pick([rec("15:01", first, { rationale: `${first} ${next}` })])?.items[0].summary, next);
  assert.equal(pick([rec("15:01", first, { rationale: first })])?.items[0].summary, "");
  // 길어서 잘린 제목인데 다른 문장이 없으면 잘리지 않은 문장을 보여 준다.
  assert.equal(pick([rec("15:01", `${first.slice(0, 20)}…`, { rationale: first })])?.items[0].summary, first);
});
