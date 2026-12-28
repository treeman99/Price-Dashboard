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
const { isReportedBy, isSupersededBy, readPulseMarks, reviewMacroPulses } = await import("./unreported-pulses.ts");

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
const news = (title: string, summary = "", date = DAY) => ({ title, summary, date });
type News = ReturnType<typeof news>;
const pick = (list: PulseAlertRecord[], n: News[] = []) => reviewMacroPulses(list, n, DAY).picked;
const heads = (list: PulseAlertRecord[], n: News[] = []) => pick(list, n)?.items.map((p) => p.headline) ?? [];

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

// ── 더 늦은 뉴스가 뒤집은 옛 펄스 ──

const SIGN = "홍길동 \"대중 칩 수출통제법 서명할 것\"…거부권 가능성 후퇴";
const NO_SIGN = "홍길동 \"대중 반도체 수출통제법 서명도, 거부권도 행사 않겠다\"…법률 제정 허용";
/** 펄스는 브리핑 전날(12-22) 05:01, 뉴스는 기본이 브리핑 당일이다. */
const overtaken = (headline: string, n: News, kst = "2026-12-22 05:01") => isSupersededBy(rec(kst, headline), n);

test("★ 2026-12-28 08:00 재현: 서명 예고 펄스는 입장을 바꾼 더 늦은 뉴스가 있으면 싣지 않는다", () => {
  const n = news(NO_SIGN, "홍길동 대통령이 서명하지 않되 거부권도 쓰지 않겠다고 밝혔다. 20일의 서명 예고를 사흘 만에 바꾼 것이다.");
  assert.equal(pick([rec("2026-12-20 05:01", SIGN)], [n]), null);
  // 뒤집었다는 설명이 없어도 날짜가 늦으면 같다.
  assert.equal(pick([rec("2026-12-20 05:01", SIGN)], [news(NO_SIGN)]), null);
});

test("결말만 바뀐 더 늦은 뉴스는 옛 펄스를 밀어낸다", () => {
  for (const [pulse, title] of [
    ["예시 하원, 가상 광물 통제법 23일 표결 예정", "예시 하원, 가상 광물 통제법 부결"],
    ["예시은행, 기준금리 인상 예고", "예시은행, 기준금리 인상 보류"],
    ["예시은행, 기준금리 인상 예고", "예시은행, 기준금리 동결…\"물가 둔화\""],
    ["홍길동 \"예시국 자동차 관세 25% 부과할 것\"", "홍길동, 예시국 자동차 관세 부과 유예"],
    [SIGN, "홍길동, 대중 반도체 수출통제 법안 서명 않고 발효 허용"],
    ["예시국, 유류세 인하 연장 검토", "예시국, 유류세 인하 연장 않기로"],
    ["예시국·모의국 무역협상 합의 임박", "예시국·모의국 무역협상 결렬"],
    ["가상항만 노조, 총파업 예고", "[속보] 가상항만 노조, 총파업 철회"],
    ["모의전자, 가상반도체 인수 추진", "모의전자, 가상반도체 인수 계획 취소…주가 급등"],
    ["홍길동, 대중 반도체 수출통제법 거부권 시사", "홍길동 대통령, 대중 반도체 수출통제법 서명"],
  ]) assert.ok(overtaken(pulse, news(title)), `${pulse} → ${title}`);
});

test("★ 같은 법안·인물·기관이 나와도 다른 사건이면 계속 싣는다", () => {
  for (const [pulse, title] of [
    // 법안에 대한 다른 나라의 반응(어느 쪽이 펄스든)
    ["모의국, 예시국 반도체 수출통제법에 보복 경고", "홍길동, 대중 반도체 수출통제법 서명 않기로"],
    [SIGN, "모의국 \"홍길동 대중 반도체 수출통제법 서명 시 보복\""],
    // 같은 인물의 같은 법안에 대한 다른 발언
    ["홍길동 \"대중 반도체 통제법, 대규모 무역전쟁 부를 수도\"", "홍길동, 대중 반도체 통제법 서명 않기로"],
    // 다른 법안·다른 대상·다른 기관
    [SIGN, "홍길동, 대중 철강 관세법 서명 거부"],
    [SIGN, "홍길동, 대중 반도체 수출통제법 서명 요구한 의원 회동 불참"],
    ["예시 하원, 가상 광물 통제법 표결 예정", "예시 상원, 가상 광물 통제법 부결"],
    ["예시은행, 기준금리 인상 예고", "모의은행, 기준금리 인상 보류"],
    ["가상항만 노조, 총파업 예고", "가상항만 노조, 임금협상 결렬"],
    ["홍길동, 대중 반도체 수출통제법 서명", "홍길동, 대중 반도체 수출통제법 예외 승인"],
    ["예시 하원, 가상 광물 통제법 통과", "예시 하원, 가상 광물 통제법 시행 촉구"],
    ["홍길동 \"예시국 자동차 관세 25% 부과할 것\"", "예시국, 홍길동 자동차 관세에 보복 관세 예고"],
    // 회차·달이 다름
    ["가상항만 노조, 2차 총파업 예고", "가상항만 노조, 1차 총파업 철회"],
    ["예시은행, 3월 기준금리 인상 예고", "예시은행, 1월 기준금리 인상 보류"],
    // 견줄 낱말이 적음
    ["홍길동 서명 예고", "홍길동 서명 거부"],
  ]) assert.ok(!overtaken(pulse, news(title)), `${pulse} / ${title}`);
  // 제목은 다른 소식이고 요약에서만 스쳐 말한 것
  assert.ok(!overtaken(SIGN, news("아시아 증시 혼조", "홍길동은 대중 반도체 수출통제법에 서명하지 않겠다고 했다.")));
});

test("★ 뉴스가 펄스보다 옛 내용이면 싣는다", () => {
  assert.ok(!overtaken(SIGN, news(NO_SIGN, "서명 예고를 바꾼 것이다.", "2026-12-21")));
  // 하루 늦게 나온 기사라도 아직 정해지지 않았다고 전하면 펄스 앞의 상태일 수 있다.
  assert.ok(!overtaken(SIGN, news("홍길동, 대중 반도체 수출통제법 서명 여부에 \"두고 보자\"")));
  assert.ok(!overtaken("예시 하원, 가상 광물 통제법 통과", news("예시 하원, 가상 광물 통제법 표결 앞둬")));
  assert.ok(!overtaken("홍길동, 대중 반도체 수출통제법 서명", news("홍길동, 대중 반도체 수출통제법 서명 예고")));
  // 날짜를 알 수 없거나 브리핑보다 미래
  assert.ok(!overtaken(SIGN, news(NO_SIGN, "", "")));
  assert.equal(pick([rec("2026-12-22 05:01", SIGN)], [news(NO_SIGN, "", "2027-12-23")])?.items.length, 1);
});

test("★ 같은 날 뉴스는 앞선 발표를 바꿨다고 밝힐 때만 앞선 것으로 본다", () => {
  const same = (summary: string, headline = SIGN) => overtaken(headline, news(NO_SIGN, summary), `${DAY} 05:01`);
  assert.ok(!same(""));
  assert.ok(!same("법안은 1월 1일 이후 법률이 된다."));
  assert.ok(same("이날 오전의 서명 예고를 몇 시간 만에 바꾼 것이다."));
  assert.ok(same("앞서 밝힌 서명 방침을 하루 만에 뒤집었다."));
  // 바꾼 것이 며칠 전 발표면 오늘 펄스가 그 뒤의 새 소식일 수 있다.
  assert.ok(!same("20일의 서명 예고를 사흘 만에 바꾼 것이다."));
  assert.ok(!same("20일의 서명 예고를 뒤집었다."));
  // 바꾸기 전 입장이 펄스와 반대면 펄스가 바뀐 뒤의 소식이다.
  assert.ok(!same("앞서 밝힌 서명 거부 방침을 뒤집었다."));
  // 펄스 자신이 다시 바뀐 소식
  assert.ok(!same("앞서 밝힌 서명 방침을 뒤집었다.", "홍길동, 입장 번복해 대중 칩 수출통제법 서명할 것"));
});

test("날짜 비교는 한국 시각으로 한다(자정 앞뒤)", () => {
  assert.ok(overtaken(SIGN, news(NO_SIGN), "2026-12-22 23:59"));
  assert.ok(!overtaken(SIGN, news(NO_SIGN), `${DAY} 00:01`));
});

// ── 모델의 표시 ──

// 12-28 17:00 회차에서 겹쳐 실린 짝(펄스 377 과 뉴스 4번)을 지어낸 이름으로 옮긴 것.
const ALLOW = "홍길동, 대중 반도체 수출통제법 서명 없이 발효 허용";
const link = (n: number) => `https://news.example.com/a/${n}`;
const linked = (n: number, title: string, summary = "") => ({ ...news(title, summary), link: link(n) });
const REFUSED = linked(4, "홍길동 칩통제법 서명 거부에도…반도체 긴장 여전", "법은 내년 1월 1일 서명 없이 성립할 전망이다.");
const OTHER = linked(5, "가상항만 물동량 증가", "화물이 늘었다.");
const review = (list: PulseAlertRecord[], n: News[], raw: unknown) => reviewMacroPulses(list, n, DAY, { raw, labeled: list });

test("★ 말이 달라 코드가 놓친 같은 소식을 모델 표시로 뺀다", () => {
  const p = [rec("08:01", ALLOW)];
  assert.deepEqual(heads(p, [OTHER, REFUSED]), [ALLOW], "코드 규칙만으로는 실린다");
  const r = review(p, [OTHER, REFUSED], [{ pulse: "P1", link: link(4) }]);
  assert.equal(r.picked, null);
  assert.deepEqual(r.byMark, [{ pulse: ALLOW, news: REFUSED.title }]);
  assert.deepEqual(r.ignored, []);
  // 이름표의 모양과 추적 매개변수는 가리지 않는다.
  for (const pulse of ["[P1]", "p1", 1, "1"]) assert.equal(review(p, [REFUSED], [{ pulse, link: `${link(4)}?utm_source=x` }]).picked, null);
});

test("표시가 없으면 코드 규칙만으로 정한다", () => {
  for (const raw of [undefined, null, []]) {
    const r = review([rec("15:01", ALLOW), rec("12:01", RATE)], [REFUSED, linked(6, RATE)], raw);
    assert.deepEqual(r.picked?.items.map((x) => x.headline), [ALLOW]);
    assert.deepEqual([r.byRule, r.byMark, r.ignored], [[RATE], [], []]);
  }
});

test("★ 틀린 표시는 이유를 남기고 무시한다 — 펄스는 실린다", () => {
  const p = [rec("08:01", ALLOW)];
  const cases: [string, unknown, RegExp][] = [
    ["최종 뉴스에 없는 기사(거르기로 빠짐·지어낸 주소)", [{ pulse: "P1", link: link(99) }], /최종 뉴스에 없는 기사/],
    ["없는 펄스", [{ pulse: "P2", link: link(4) }], /P2\(없는 펄스\)/],
    ["P0", [{ pulse: "P0", link: link(4) }], /없는 펄스/],
    ["엉뚱한 뉴스", [{ pulse: "P1", link: link(5) }], /겹치는 핵심어 부족/],
    ["배열이 아님", { P1: link(4) }, /형식 오류/],
    ["문자열", "형식 깨짐", /형식 오류/],
    ["빈 항목", [null], /형식 오류/],
    ["link 없음", [{ pulse: "P1", link: null }], /형식 오류/],
    ["link 가 순번", [{ pulse: "P1", link: 4 }], /형식 오류/],
    ["펄스 이름표 없음", [{ link: link(4) }], /형식 오류/],
  ];
  for (const [name, raw, why] of cases) {
    const r = review(p, [REFUSED, OTHER], raw);
    assert.deepEqual(r.picked?.items.map((x) => x.headline), [ALLOW], name);
    assert.equal(r.ignored.length, 1, name);
    assert.match(r.ignored[0], why, name);
  }
  // 틀린 표시가 섞여도 올바른 표시는 쓴다.
  assert.equal(review(p, [REFUSED], [null, { pulse: "P9", link: link(4) }, { pulse: "P1", link: link(4) }]).picked, null);
});

test("link 없는 뉴스는 가리킬 수 없다", () => {
  const { marked } = readPulseMarks({ raw: [{ pulse: "P1", link: "" }], labeled: [rec("08:01", ALLOW)] }, [{ ...REFUSED, link: null }]);
  assert.equal(marked.size, 0);
});

test("★ 같은 사건은 최신 펄스에 붙은 표시만 쓴다 — 앞 소식만 실렸으면 최신 소식이 나온다", () => {
  const p = [rec("15:01", ALLOW, {}, "chip-act-sign"), rec("09:01", "홍길동, 수출통제법 서명에 두고 보자", {}, "chip-act-sign")];
  const r = review(p, [REFUSED], [{ pulse: "P2", link: link(4) }]);
  assert.deepEqual(r.picked?.items.map((x) => x.headline), [ALLOW]);
  assert.match(r.ignored[0], /더 새 펄스/);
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

/** 뉴스 목록과 표시를 직접 정한 응답. */
const marked = (items: { title: string; summary?: string; link: string | null }[], pulseNews?: unknown) =>
  JSON.stringify({
    indices: [], analyses: [], watchlist: [], positions: [], notes: null,
    news: items.map((n) => ({ source: "가상일보", date: DAY, summary: "요약", bucket: "수급", ...n })),
    ...(pulseNews === undefined ? {} : { pulseNews }),
  });
const shown = (s: { unreportedPulses?: { items: { headline: string }[] } }) => s.unreportedPulses?.items.map((p) => p.headline) ?? [];

test("★ 브리핑 끝까지: 확인된 표시로 빼고, 표시는 저장하지 않으며, 이유를 로그 한 줄에 남긴다", async () => {
  store(`${DAY} 07:01`, rec("07:01", MINERAL));
  store(`${DAY} 07:02`, rec("07:02", ALLOW));
  answer = marked([OTHER, REFUSED], [{ pulse: "P1", link: link(4) }, { pulse: "P2", link: link(5) }]);
  const lines: string[] = [];
  const spy = mock.method(console, "log", (...a: unknown[]) => void lines.push(a.join(" ")));
  const s = await brief(`${DAY} 08:00`);
  spy.mock.restore();
  assert.deepEqual(shown(s), [MINERAL]);
  assert.ok(!("pulseNews" in s) && !("pulseNews" in getStockSnapshot("kr")!));
  const line = lines.filter((l) => l.includes(`증시 뉴스에 없는 거시 펄스 [kr] ${DAY} 슬롯 08:00 — 읽은 2건 중 1건 표시`));
  assert.equal(line.length, 1);
  assert.ok(line[0].includes(`모델 표시로 뺌 1건: ${ALLOW} → 뉴스 "${REFUSED.title}"`));
  assert.match(line[0], /코드 규칙으로 뺌 0건 \| .*무시한 표시 1건: P2 예시국/);
});

test("★ 거르기로 뉴스가 빠지거나 합쳐져 순서가 밀려도 다른 뉴스를 가리키지 않는다", async () => {
  const promo = { title: "홍보 글", link: "https://thecompanychronicle.com/x" };
  const run1 = async (items: Parameters<typeof marked>[0], to: string) => {
    db().exec("DELETE FROM stock_pulse_alerts; DELETE FROM stock_briefings; DELETE FROM stock_runs");
    store(`${DAY} 07:02`, rec("07:02", ALLOW));
    answer = marked(items, [{ pulse: "P1", link: to }]);
    return brief(`${DAY} 08:00`);
  };
  // 앞의 두 건이 빠져 4번째 뉴스가 2번째가 됐다.
  const moved = await run1([promo, OTHER, { ...OTHER, title: "같은 기사" }, REFUSED], link(4));
  assert.equal(moved.news.length, 2);
  assert.deepEqual(shown(moved), []);
  // 가리킨 뉴스가 홍보성 사이트라 빠졌다.
  const gone = await run1([{ ...REFUSED, link: promo.link }, OTHER], promo.link);
  assert.deepEqual(shown(gone), [ALLOW]);
  // 날짜가 없어 빠졌다.
  const undated = await run1([{ ...REFUSED, date: "어제" } as typeof REFUSED, OTHER], link(4));
  assert.deepEqual(shown(undated), [ALLOW]);
  // 같은 기사로 합쳐졌으면 내용은 남은 뉴스의 요약에 있다.
  const merged = await run1([{ ...OTHER, link: link(4) }, REFUSED], link(4));
  assert.equal(merged.news.length, 1);
  assert.deepEqual(shown(merged), []);
});

test("★ 표시 칸의 형식이 깨져도 브리핑은 나간다", async () => {
  store(`${DAY} 07:02`, rec("07:02", ALLOW));
  const ok = marked([REFUSED]);
  for (const tail of [',\n"pulseNews":[{"pulse":"P1","link":}', ',"pulseNews":[{"pulse":"P1","link":"https://a.b"}', ',"pulseNews": P1}', ',"pulseNews":{"P1":4}}', '\n"pulseNews":[]}', ',"pulseNews":"없음"}']) {
    for (const t of ["stock_briefings", "stock_runs"]) db().exec(`DELETE FROM ${t}`);
    answer = ok.slice(0, -1) + tail;
    const s = await brief(`${DAY} 08:00`);
    assert.equal(s.source, "llm", tail);
    assert.equal(s.news.length, 1, tail);
    assert.deepEqual(shown(s), [ALLOW], tail);
  }
});

test("★ 거시 펄스가 없는 국내 회차와 미국 브리핑은 지시문과 출력이 그대로다", async () => {
  const prompts: string[] = [];
  const undo = __setAgentQueryDepsForTest({ runClaude: async (p: string) => (prompts.push(p), answer) });
  try {
    answer = marked([OTHER], [{ pulse: "P1", link: link(5) }]); // 시키지 않은 칸을 지어내도 버린다
    const none = await brief(`${DAY} 08:00`);
    assert.ok(!("pulseNews" in none) && !("unreportedPulses" in none));
    store(`${DAY} 16:01`, rec("16:01", ALLOW));
    const us = await brief(`${DAY} 17:00`, "us");
    assert.ok(!("pulseNews" in us) && !("unreportedPulses" in us));
    for (const p of prompts) {
      assert.doesNotMatch(p, /pulseNews|P번호|\[P1\]/);
      assert.ok(p.endsWith('"notes":string|null}'));
    }
    await brief(`${DAY} 17:00`);
    assert.match(prompts[2], /- \[P1\] .*발효 허용/);
    assert.ok(prompts[2].endsWith('"notes":string|null,\n"pulseNews":[{"pulse":"P1","link":string}]}'));
    // 표시 칸과 이름표를 떼면 예전 지시문과 같다.
    const plain = prompts[2].replace(/\n- pulseNews\[\][\s\S]*?하지 마라\.(?=\n\n출력 형식)/, "").replace(/,\n"pulseNews":.*\]\}$/, "}").replace("[P1] ", "");
    assert.doesNotMatch(plain, /pulseNews|P번호|\[P1\]/);
  } finally {
    undo();
  }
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
