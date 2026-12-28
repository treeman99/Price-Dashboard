import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPrompt,
  krPhase,
  KR_MIN_NEWS,
  extractJson,
  normalizeVerdict,
  normalizeAttention,
  normalizeBucket,
  normalizeNewsItem,
  normalizeAnalysisNarrative,
  normalizeWatchNarrative,
  normalizeIndexNarrative,
  normalizeCurated,
  emptySnapshot,
  holidaySnapshot,
  STOCK_DISCLAIMER,
  NEWS_BUCKETS,
  type StockPromptInput,
} from "./curate.ts";
import { NEWS_SOURCE_RULES } from "./news-sources.ts";

// ── 픽스처 ──

function krInput(over: Partial<StockPromptInput> = {}): StockPromptInput {
  return {
    market: "kr",
    today: "2026-07-17",
    sessionDate: "2026-07-17",
    now: "2026-07-17 08:00",
    quotes: [
      {
        symbol: "005930",
        name: "삼성전자",
        quoteCode: "005930",
        exchange: "코스피",
        close: 346500,
        changePct: 1.23,
        weekChangePct: -2.5,
        ma5: 344000,
        ma20: 339000,
        currency: "KRW",
      },
      {
        symbol: "000660",
        name: "SK하이닉스",
        quoteCode: "000660",
        exchange: "코스피",
        close: null,
        changePct: null,
        weekChangePct: null,
        ma5: null,
        ma20: null,
        currency: "KRW",
      },
    ],
    indices: [
      { name: "코스피", value: 3120.55, changePct: 0.42 },
      { name: "코스닥", value: 837.43, changePct: -0.11 },
    ],
    exchangeRate: { value: 1385.5, changePct: 0.2 },
    // 기본 role 은 'both'(현행 혼합 브리핑) — 역할 분리 이전 동작을 그대로 단언하기 위해서다.
    role: "both",
    ...over,
  };
}

function usInput(over: Partial<StockPromptInput> = {}): StockPromptInput {
  return {
    market: "us",
    today: "2026-07-17",
    sessionDate: "2026-07-16",
    now: "2026-07-17 18:00",
    quotes: [
      {
        symbol: "NVDA",
        name: "엔비디아",
        quoteCode: "NVDA.O",
        exchange: "나스닥 증권거래소",
        close: 295.95,
        changePct: -1.63,
        weekChangePct: 3.1,
        ma5: 298.2,
        ma20: 290.11,
        currency: "USD",
      },
    ],
    indices: [
      { name: "다우", value: 44100.2, changePct: 0.31 },
      { name: "S&P 500", value: 6300.1, changePct: 0.12 },
      { name: "나스닥", value: 20500.9, changePct: -0.44 },
    ],
    exchangeRate: null,
    role: "both",
    ...over,
  };
}

// ── buildPrompt: 시장별 분기 ──

test("buildPrompt(kr) — 한국장 개장 전 프리뷰 문구와 KR 전용 주제를 담는다", () => {
  const p = buildPrompt(krInput());
  assert.match(p, /한국장\(KRX\)/);
  assert.match(p, /개장 전/);
  assert.match(p, /한국은행/);
  assert.match(p, /원달러 환율/);
  assert.match(p, /전일 미국장 결과가 오늘 한국장에 미치는 영향/);
  assert.match(p, /아시아 증시/);
  assert.match(p, /외국인·기관 수급/);
  // 미국장 전용 주제는 들어오면 안 된다.
  assert.doesNotMatch(p, /프리마켓/);
  assert.doesNotMatch(p, /FOMC/);
});

test("buildPrompt(kr) — 17:00 슬롯은 마감 후, 장중 실행은 장중 문구로 시각과 맞춘다(08:00 문구는 그대로)", () => {
  const at = (now: string) => buildPrompt(krInput({ now }));
  const before = at("2026-07-17 08:00");
  assert.ok(
    before.includes(
      "이 브리핑은 **한국장 개장 전(09:00 개장) 프리뷰**다. 오늘 2026-07-17 한국장을 앞두고\n알아야 할 사실을 정리한다.\n\n⛔ **도구는"
    ),
    "아침 브리핑 첫머리는 한 글자도 바뀌지 않는다"
  );
  assert.match(before, /1\. 코스피·코스닥 시황과 전일 마감 배경\n/);

  const after = at("2026-07-17 17:00");
  assert.match(after, /한국장 마감 후 정리/);
  assert.match(after, /정규장은 15:30 에 이미 끝났고/);
  assert.match(after, /다음 거래일을 앞두고/);
  assert.doesNotMatch(after, /개장 전|한국장을 앞두고/);

  const open = at("2026-07-17 10:20");
  assert.match(open, /한국장 장중 점검/);
  assert.doesNotMatch(open, /개장 전|마감 후 정리/);
  // 조사 주제 수·분류·출력 형식은 세 시점이 같다(최소 건수 지시의 '당일' 기준만 다르다).
  const tail = (p: string) => p.slice(p.indexOf("6. 글로벌 무역·관세 이슈")).replace(/^- .+ 나온 기사를 먼저/m, "- 기사를 먼저");
  assert.equal(tail(after), tail(before));
  assert.equal(tail(open), tail(before));
});

test("buildPrompt — 최소 뉴스 건수 지시는 한국장에만 있고, 오래되거나 관계없는 기사로 채우지 말라는 조건이 함께 있다", () => {
  const at = (now: string) => buildPrompt(krInput({ now }));
  for (const [now, fresh] of [
    ["2026-07-17 08:00", "지난 24시간 안에 나온 기사"],
    ["2026-07-17 10:20", "오늘(2026-07-17) 나온 기사"],
    ["2026-07-17 17:00", "오늘(2026-07-17) 나온 기사"],
  ]) {
    const p = at(now);
    assert.ok(p.includes(`**서로 다른 소식 ${KR_MIN_NEWS}건 이상**`), now);
    assert.ok(p.includes(`${fresh}를 먼저 채워라`), now);
    assert.match(p, /오래된 기사나 한국장과 관계없는 기사를 넣지 마라/);
    assert.match(p, /있는 만큼만 담는다/);
  }
  for (const role of ["both", "close", "preview"] as const) {
    assert.doesNotMatch(buildPrompt(usInput({ role })), /최소 건수|\d+건 이상/, `미국장 ${role}`);
  }
});

test("buildPrompt — 뉴스 출처 지시는 미국장 모든 역할에만 있고, 한국장 작성 지침에는 아무것도 끼어들지 않는다", () => {
  const news = (p: string) => p.slice(p.indexOf("- news[]:"), p.indexOf("- analyses[]:"));
  const base = `- news[]: 조사한 뉴스를 bucket 별로 정리한다. date 는 발행일 "YYYY-MM-DD". 링크는 실제 기사 URL.
  최근(1~2일 내) 기사를 우선하고, 날짜가 불명확하면 넣지 마라.
`;
  for (const role of ["both", "close", "preview"] as const) {
    assert.equal(news(buildPrompt(usInput({ role }))), `${base}${NEWS_SOURCE_RULES}\n`, role);
  }
  for (const time of ["08:00", "10:20", "17:00"]) {
    const p = buildPrompt(krInput({ now: `2026-07-17 ${time}` }));
    assert.equal(news(p), base, time);
    assert.doesNotMatch(p, /기사 하나\(같은 링크\)|thecompanychronicle|홍보 글/, time);
  }
});

test("buildPrompt — 메모 지침은 모든 브리핑에 한 번씩 있고, 확인하지 못한 내용은 적고 작업 과정은 적지 말라고 한다", () => {
  const notes = (p: string) => p.slice(p.indexOf("- notes:"), p.indexOf("출력 형식 —"));
  const inputs = [
    ...["08:00", "10:20", "17:00"].map((t) => krInput({ now: `2026-07-17 ${t}` })),
    ...(["both", "close", "preview"] as const).map((role) => usInput({ role })),
  ];
  for (const input of inputs) {
    const p = buildPrompt(input);
    const label = `${input.market} ${input.role} ${input.now}`;
    assert.equal(p.split("- notes:").length, 2, label);
    const [keep, drop] = notes(p).split("· 적지 않을 것:");
    assert.match(keep, /다음 일정, 확인하지 못한 내용.*수치가 서로 다른 이유.*검색 요약에 기댄 내용/, label);
    assert.match(keep, /두세 문장\(400자 안\).*나열하지 마라/, label);
    assert.match(keep, /확인하지 못한 내용은 꼭 적는다.*본문에 이미 있는 말부터 줄인다/, label);
    assert.match(drop, /도구를 몇 번.*지시를 지켰는지 어겼는지.*오류 없이 끝났는지/, label);
    // 확인하지 못한 내용이 '적지 않을 것'에 섞이면 모델이 숨길 수 있다.
    assert.doesNotMatch(drop, /확인|찾지 못/, label);
    assert.match(p, /도구는 반드시 한 번에 하나씩만 호출하라/, label);
  }
});

test("normalizeCurated — 메모는 코드로 거르지 않는다(확인하지 못한 내용을 잘못 빼지 않게)", () => {
  const notes = "원문을 열지 못해 검색 요약으로 확인했다. 도구 호출이 실패해 24일 국고채 금리는 확인하지 못했다.";
  assert.equal(normalizeCurated({ news: [], notes }, "kr").notes, notes);
});

test("krPhase — 정규장 09:00~15:30 경계, 거래일이 오늘이 아니거나 시각을 모르면 개장 전", () => {
  const d = "2026-07-17";
  assert.equal(krPhase(`${d} 08:59`, d), "before");
  assert.equal(krPhase(`${d} 09:00`, d), "open");
  assert.equal(krPhase(`${d} 15:29`, d), "open");
  assert.equal(krPhase(`${d} 15:30`, d), "after");
  assert.equal(krPhase("2026-07-16 17:00", d), "before");
  assert.equal(krPhase(`${d} 17:00`, null), "before");
  assert.equal(krPhase("", d), "before");
});

test("buildPrompt(us) — 어젯밤 결산 + 오늘 밤 프리뷰 두 성격을 모두 담는다", () => {
  const p = buildPrompt(usInput());
  assert.match(p, /미국장\(뉴욕\)/);
  assert.match(p, /뉴욕 종가 결산/);
  assert.match(p, /오늘 밤 개장 프리뷰/);
  assert.match(p, /CPI·고용·FOMC/);
  assert.match(p, /선물·프리마켓/);
  assert.match(p, /연준/);
  // 한국장 전용 주제는 들어오면 안 된다.
  assert.doesNotMatch(p, /한국은행/);
});

test("buildPrompt — 시장별 뉴스 bucket 목록을 프롬프트에 명시한다", () => {
  const kr = buildPrompt(krInput());
  for (const b of NEWS_BUCKETS.kr) assert.ok(kr.includes(b), `kr 프롬프트에 bucket "${b}" 누락`);
  // 미국장 전용 bucket 이 한국장 프롬프트에 새어 들어가면 안 된다.
  // ("전일 마감"은 KR 조사 주제 문장에도 등장하는 표현이라 판별에 못 쓴다 — US 고유 bucket 으로 확인)
  assert.doesNotMatch(kr, /금리·통화/);
  assert.doesNotMatch(kr, /오늘 밤 일정/);

  const us = buildPrompt(usInput());
  for (const b of NEWS_BUCKETS.us) assert.ok(us.includes(b), `us 프롬프트에 bucket "${b}" 누락`);
  assert.doesNotMatch(us, /"수급"/); // KR 전용 bucket
});

// ── buildPrompt: 시세 표 주입 (LLM 이 숫자를 지어내지 않게 하는 핵심) ──

test("buildPrompt — 등록 종목의 확정 시세를 표로 주입한다", () => {
  const p = buildPrompt(krInput());
  assert.match(p, /삼성전자/);
  assert.match(p, /005930/);
  assert.match(p, /346,500/); // 종가
  assert.match(p, /\+1\.23%/); // 등락률(양수는 + 부호)
  assert.match(p, /-2\.50%/); // 5일 등락률
  assert.match(p, /344,000/); // MA5
  assert.match(p, /339,000/); // MA20
});

test("buildPrompt — 조회 실패 종목은 '조회실패'로 표기해 남긴다(숫자를 지어내지 않게)", () => {
  const p = buildPrompt(krInput());
  assert.match(p, /SK하이닉스/);
  assert.match(p, /조회실패/);
  assert.match(p, /표에 "조회실패"면 그 숫자를 언급하지 마라/);
});

test("buildPrompt — 지수와 환율의 확정 값을 주입한다", () => {
  const p = buildPrompt(krInput());
  assert.match(p, /코스피: 3,120\.55 \(\+0\.42%\)/);
  assert.match(p, /코스닥: 837\.43 \(-0\.11%\)/);
  assert.match(p, /원달러 환율: 1,385\.5 \(\+0\.2/);
});

test("buildPrompt — 환율 조회 실패 시 '조회실패'로 표기한다", () => {
  const p = buildPrompt(usInput());
  assert.match(p, /원달러 환율: 조회실패/);
});

test("buildPrompt — 등록 종목이 없으면 analyses 를 빈 배열로 내라고 지시한다", () => {
  const p = buildPrompt(krInput({ quotes: [] }));
  assert.match(p, /등록된 종목이 없습니다/);
  assert.match(p, /analyses 는 빈 배열로 출력하라/);
});

test("buildPrompt — 대상 거래일/수집일/현재 시각을 명시한다", () => {
  const p = buildPrompt(usInput());
  assert.ok(p.includes("2026-07-16"), "sessionDate 누락");
  assert.ok(p.includes("2026-07-17"), "today 누락");
  assert.ok(p.includes("2026-07-17 18:00"), "now 라벨 누락");
});

test("buildPrompt — sessionDate 가 null 이어도 throw 하지 않는다", () => {
  const p = buildPrompt(krInput({ sessionDate: null }));
  assert.match(p, /거래일 미상/);
});

// ── buildPrompt: 절대 규칙 (투자 권유 금지 / 숫자 위조 금지) ──

test("buildPrompt — 투자 권유 금지 문구가 두 시장 모두에 들어간다", () => {
  for (const p of [buildPrompt(krInput()), buildPrompt(usInput())]) {
    assert.match(p, /투자 권유 금지/);
    assert.match(p, /매수·매도·비중확대/);
    assert.match(p, /절대 쓰지 마라/);
    assert.match(p, /관측 가능한 사실/);
    // 관심 종목이 추천이 아님을 명시
    assert.match(p, /추천이 아니다|추천이 아니라/);
    assert.match(p, /시장에서 왜 거론되는지/);
  }
});

test("buildPrompt — 숫자 위조 금지 문구가 두 시장 모두에 들어간다", () => {
  for (const p of [buildPrompt(krInput()), buildPrompt(usInput())]) {
    assert.match(p, /숫자를 지어내지 마라/);
    assert.match(p, /표의 숫자만 인용하라/);
    assert.match(p, /추정·계산·기억으로 숫자를 채우지 마라/);
    // 서술문 안의 숫자는 서버가 덮어쓸 수 없다는 경고가 핵심이다.
    assert.match(p, /서술문.*안의 숫자는 덮어쓸 수 없다/);
  }
});

test("buildPrompt — rationale/risks 가 필수임을 알린다(비면 폐기)", () => {
  const p = buildPrompt(krInput());
  assert.match(p, /rationale 과 risks 는 필수다/);
  assert.match(p, /폐기된다/);
});

test("buildPrompt — verdict 허용 이모지를 명시한다", () => {
  const p = buildPrompt(krInput());
  for (const v of ["📈", "📉", "➡️"]) assert.ok(p.includes(v), `verdict 이모지 ${v} 누락`);
});

// ── extractJson ──

test("extractJson — 앞뒤 잡텍스트가 있어도 JSON 을 뽑는다", () => {
  const o = extractJson('설명 텍스트\n{"news":[],"notes":null}\n끝') as Record<string, unknown>;
  assert.deepEqual(o, { news: [], notes: null });
});

test("extractJson — JSON 이 없으면 throw", () => {
  assert.throws(() => extractJson("JSON 없음"), /JSON 미발견/);
});

// ── 정규화: verdict / attention / bucket ──

test("normalizeVerdict — 허용 이모지는 통과, 그 외는 중립(➡️)", () => {
  assert.equal(normalizeVerdict("📈"), "📈");
  assert.equal(normalizeVerdict("📉"), "📉");
  assert.equal(normalizeVerdict(" ➡️ "), "➡️");
  assert.equal(normalizeVerdict("매수"), "➡️"); // 투자 권유 표현이 새어 나오면 중립으로 접는다
  assert.equal(normalizeVerdict(undefined), "➡️");
  assert.equal(normalizeVerdict(42), "➡️");
});

test("normalizeAttention — 이모지 누락은 복원하고, 미지 값은 중립(⚡중)", () => {
  assert.equal(normalizeAttention("🔥강"), "🔥강");
  assert.equal(normalizeAttention("강"), "🔥강");
  assert.equal(normalizeAttention("약"), "💧약");
  assert.equal(normalizeAttention("아주강함"), "⚡중");
  assert.equal(normalizeAttention(null), "⚡중");
});

test("normalizeBucket — 시장별 허용 목록 밖이면 마지막 값으로 접는다", () => {
  assert.equal(normalizeBucket("수급", "kr"), "수급");
  assert.equal(normalizeBucket("전일 마감", "us"), "전일 마감");
  // kr 목록에 "전일 마감"은 없다 → fallback
  assert.equal(normalizeBucket("전일 마감", "kr"), "관심 종목 후보");
  assert.equal(normalizeBucket("지어낸분류", "us"), "관심 종목 후보");
  assert.equal(normalizeBucket(undefined, "kr"), "관심 종목 후보");
});

// ── 정규화: 뉴스 ──

test("normalizeNewsItem — 정상 항목을 통과시킨다", () => {
  const n = normalizeNewsItem(
    {
      title: "코스피 상승 마감",
      source: "연합뉴스",
      date: "2026-07-16",
      summary: "외국인 순매수",
      link: "https://example.com/a",
      bucket: "수급",
    },
    "kr"
  );
  assert.deepEqual(n, {
    title: "코스피 상승 마감",
    source: "연합뉴스",
    date: "2026-07-16",
    summary: "외국인 순매수",
    link: "https://example.com/a",
    bucket: "수급",
  });
});

test("normalizeNewsItem — 제목/날짜가 없거나 형식이 틀리면 버린다", () => {
  assert.equal(normalizeNewsItem({ date: "2026-07-16", title: "" }, "kr"), null);
  assert.equal(normalizeNewsItem({ title: "제목", date: "2026/07/16" }, "kr"), null);
  assert.equal(normalizeNewsItem({ title: "제목", date: "어제" }, "kr"), null);
  assert.equal(normalizeNewsItem({ title: "제목" }, "kr"), null);
  assert.equal(normalizeNewsItem(null, "kr"), null);
});

test("normalizeNewsItem — 빈 링크는 null 로 접는다", () => {
  const n = normalizeNewsItem({ title: "t", date: "2026-07-16", link: "   " }, "kr");
  assert.equal(n?.link, null);
});

// ── 정규화: 분석 (rationale/risks 필수) ──

const goodAnalysis = {
  symbol: "005930",
  name: "삼성전자",
  summary: "HBM 공급 계약 보도",
  outlook: "수급 개선 관측",
  rationale: "외국인 5일 연속 순매수",
  risks: "메모리 가격 조정 가능성",
  verdict: "📈",
};

test("normalizeAnalysisNarrative — 정상 항목을 통과시킨다", () => {
  const a = normalizeAnalysisNarrative(goodAnalysis);
  assert.equal(a?.symbol, "005930");
  assert.equal(a?.rationale, "외국인 5일 연속 순매수");
  assert.equal(a?.verdict, "📈");
});

test("normalizeAnalysisNarrative — rationale 이 비면 항목을 폐기한다", () => {
  assert.equal(normalizeAnalysisNarrative({ ...goodAnalysis, rationale: "" }), null);
  assert.equal(normalizeAnalysisNarrative({ ...goodAnalysis, rationale: "   " }), null);
  assert.equal(normalizeAnalysisNarrative({ ...goodAnalysis, rationale: undefined }), null);
});

test("normalizeAnalysisNarrative — risks 가 비면 항목을 폐기한다", () => {
  assert.equal(normalizeAnalysisNarrative({ ...goodAnalysis, risks: "" }), null);
  assert.equal(normalizeAnalysisNarrative({ ...goodAnalysis, risks: "  \n " }), null);
  assert.equal(normalizeAnalysisNarrative({ ...goodAnalysis, risks: null }), null);
});

test("normalizeAnalysisNarrative — symbol 이 없으면 폐기한다(시세를 붙일 수 없다)", () => {
  assert.equal(normalizeAnalysisNarrative({ ...goodAnalysis, symbol: "" }), null);
});

// ── 정규화: 관심 종목 ──

test("normalizeWatchNarrative — attention/levels 를 포함해 통과시킨다", () => {
  const w = normalizeWatchNarrative({ ...goodAnalysis, attention: "🔥강", levels: "35만원 지지" });
  assert.equal(w?.attention, "🔥강");
  assert.equal(w?.levels, "35만원 지지");
});

test("normalizeWatchNarrative — 빈 levels 는 null, rationale 이 비면 폐기(분석과 동일 규칙)", () => {
  assert.equal(normalizeWatchNarrative({ ...goodAnalysis, levels: "" })?.levels, null);
  assert.equal(normalizeWatchNarrative({ ...goodAnalysis, rationale: "" }), null);
});

// ── 정규화: 지수 ──

test("normalizeIndexNarrative — rationale 이 없으면 outlook 을 표시하지 않는다", () => {
  const i = normalizeIndexNarrative({ name: "코스피", comment: "상승", outlook: "추가 상승 관측" });
  assert.equal(i?.comment, "상승");
  assert.equal(i?.outlook, null, "근거(rationale) 없는 전망은 노출하지 않아야 한다");
  assert.equal(i?.rationale, null);
});

test("normalizeIndexNarrative — rationale 이 있으면 outlook 을 유지한다", () => {
  const i = normalizeIndexNarrative({
    name: "코스피",
    comment: "상승",
    outlook: "추가 상승 관측",
    rationale: "반도체 수출 지표 개선",
  });
  assert.equal(i?.outlook, "추가 상승 관측");
  assert.equal(i?.rationale, "반도체 수출 지표 개선");
});

test("normalizeIndexNarrative — name 이 없으면 폐기한다(값을 붙일 수 없다)", () => {
  assert.equal(normalizeIndexNarrative({ comment: "상승" }), null);
});

// ── normalizeCurated ──

test("normalizeCurated — 유효 항목만 남기고 무효 항목을 폐기한다", () => {
  const n = normalizeCurated(
    {
      indices: [{ name: "코스피", comment: "c", rationale: "r", outlook: "o" }, { comment: "이름없음" }],
      news: [
        { title: "정상", date: "2026-07-16", bucket: "수급" },
        { title: "날짜없음" },
      ],
      analyses: [goodAnalysis, { ...goodAnalysis, symbol: "000660", risks: "" }],
      watchlist: [{ ...goodAnalysis, symbol: "035420", name: "네이버", attention: "⚡중" }],
      notes: "  메모  ",
    },
    "kr"
  );
  assert.equal(n.indices.length, 1);
  assert.equal(n.news.length, 1);
  assert.equal(n.analyses.length, 1, "risks 빈 분석은 폐기되어야 한다");
  assert.equal(n.analyses[0].symbol, "005930");
  assert.equal(n.watchlist.length, 1);
  assert.equal(n.notes, "메모");
});

test("normalizeCurated — 등록 종목과 겹치는 watchlist 항목을 제거한다", () => {
  const n = normalizeCurated(
    {
      analyses: [goodAnalysis],
      // 같은 종목(005930)이 관심 종목에도 올라온 경우 — 중복 노출 방지
      watchlist: [{ ...goodAnalysis, attention: "🔥강" }, { ...goodAnalysis, symbol: "035420" }],
    },
    "kr"
  );
  assert.equal(n.watchlist.length, 1);
  assert.equal(n.watchlist[0].symbol, "035420");
});

test("normalizeCurated — 배열이 아닌/누락된 필드를 빈 배열로 접는다", () => {
  const n = normalizeCurated({ news: "배열아님", analyses: null }, "us");
  assert.deepEqual(n.indices, []);
  assert.deepEqual(n.news, []);
  assert.deepEqual(n.analyses, []);
  assert.deepEqual(n.watchlist, []);
  assert.equal(n.notes, null);
});

test("normalizeCurated — 완전 빈 입력에도 throw 하지 않는다", () => {
  const n = normalizeCurated({}, "kr");
  assert.equal(n.news.length, 0);
  assert.equal(normalizeCurated(null, "kr").news.length, 0);
});

// ── 스냅샷 상수 ──

test("emptySnapshot — source='empty' + 면책 문구 포함", () => {
  const s = emptySnapshot("kr", "2026-07-17", "실패 사유");
  assert.equal(s.source, "empty");
  assert.equal(s.market, "kr");
  assert.equal(s.date, "2026-07-17");
  assert.equal(s.closed, false);
  assert.equal(s.disclaimer, STOCK_DISCLAIMER);
  assert.equal(s.notes, "실패 사유");
});

test("holidaySnapshot — source='holiday'(empty 아님) + closed=true", () => {
  const s = holidaySnapshot("kr", "2026-07-17", "2026-07-20", "설날");
  // 'empty'와 구분되어야 후퇴 방지 가드가 휴장을 실패로 오인하지 않는다.
  assert.equal(s.source, "holiday");
  assert.equal(s.closed, true);
  assert.equal(s.closedReason, "설날");
  // ⚠️ date 는 수집일(오늘)이어야 catch-up 이 무한 재시도하지 않는다.
  assert.equal(s.date, "2026-07-17");
  assert.equal(s.sessionDate, "2026-07-20");
  assert.equal(s.disclaimer, STOCK_DISCLAIMER);
});

test("STOCK_DISCLAIMER — 추천 아님·책임 소재를 모두 명시한다", () => {
  assert.match(STOCK_DISCLAIMER, /투자 판단의 근거로 사용하지 마세요/);
  assert.match(STOCK_DISCLAIMER, /매수 추천이 아니며/);
  assert.match(STOCK_DISCLAIMER, /투자 손실 책임은 투자자 본인/);
});

test("buildPrompt(kr): watchlist 지침에 미국 티커 예시가 없다 — 한국장에 NVDA 가 올라온 원인", () => {
  const p = buildPrompt(krInput());
  assert.ok(!p.includes("NVDA"), "한국장 프롬프트에 미국 티커 리터럴이 남으면 안 된다");
  assert.ok(p.includes("**KRX 상장 종목만**"));
  assert.ok(p.includes("해외 상장 종목을 watchlist 에 넣지 마라"));
  // '해외 참고' 섹션의 존재를 모델에게 알리지 않는다 — 칸이 있다고 알려주면 채우기 시작한다.
  assert.ok(!p.includes("해외 참고"), "구제 경로를 프롬프트에 노출하면 해외 종목 생산을 부추긴다");
});

test("buildPrompt(us): 미국장은 티커 예시를 쓰고 한국 종목을 금지한다", () => {
  const p = buildPrompt({ ...krInput(), market: "us" });
  assert.ok(p.includes('**티커**("AAPL")'));
  assert.ok(p.includes("해외 상장 종목을 watchlist 에 넣지 마라"));
  assert.ok(!p.includes("해외 참고"));
});

// ── buildPrompt: 미국장 역할 분기 ────────────────────────────────────
//
// role='both' 는 기존 usSection 을 그대로 재사용하므로 위쪽의 기존 단언들이 변경 없이
// 통과한다 — 그것이 단일 슬롯 사용자의 하위호환 보증이다. 아래는 새 두 역할만 다룬다.

test("buildPrompt(us/close) — 마감 결산만 다루고 오늘 밤 전망은 배제한다", () => {
  const p = buildPrompt(usInput({ role: "close", sessionDate: "2026-07-17" }));
  assert.match(p, /마감 결산/);
  assert.match(p, /이미 마감된 뉴욕 세션/);
  assert.match(p, /2026-07-17/);
  // 결산 전용 주제
  assert.match(p, /섹터별 등락/);
  assert.match(p, /시간외/);
  // 프리뷰 전용 주제가 새어 들어오면 두 브리핑이 같은 내용을 반복한다.
  assert.doesNotMatch(p, /선물·프리마켓/);
  assert.doesNotMatch(p, /오늘 밤 예정된 실적발표/);
  // 오늘 밤 전망 금지 지시가 실제로 들어 있어야 한다.
  assert.match(p, /오늘 밤 개장 전망은 담지 마라/);
});

test("buildPrompt(us/preview) — 아직 열리지 않은 세션임을 못박고 결산 반복을 금한다", () => {
  const p = buildPrompt(usInput({ role: "preview", sessionDate: "2026-07-20" }));
  assert.match(p, /개장 프리뷰/);
  assert.match(p, /아직 열리지 않았다/); // 섹션 본문
  assert.match(p, /아직 개장 전이다/); // 헤더 거래일 문장
  assert.match(p, /2026-07-20/);
  // 프리뷰 전용 주제
  assert.match(p, /선물·프리마켓/);
  assert.match(p, /CPI·고용·FOMC/);
  // 지어낸 종가 방지 — 이 프롬프트의 최대 위험이라 문구를 테스트로 못박는다.
  assert.match(p, /절대 지어내지 마라/);
  assert.match(p, /직전 마감 세션 기준/);
  // 결산 전용 상세 주제는 빠져야 한다.
  assert.doesNotMatch(p, /섹터별 등락/);
});

test("buildPrompt — 역할별 뉴스 bucket 목록이 프롬프트에 반영된다", () => {
  const close = buildPrompt(usInput({ role: "close" }));
  assert.ok(close.includes("전일 마감"));
  assert.doesNotMatch(close, /"오늘 밤 일정"/);

  const preview = buildPrompt(usInput({ role: "preview" }));
  assert.ok(preview.includes("오늘 밤 일정"));
  assert.doesNotMatch(preview, /"전일 마감"/);
});

test("normalizeBucket — 역할별 목록 밖 값은 중립 버킷('산업·기업')으로 접힌다", () => {
  // ⚠️ normalizeBucket 은 목록 밖 값을 드롭하지 않고 **배열의 마지막 원소**로 접는다.
  // 폴백 목적지가 "관심 종목 후보"(투자 추천 오해 소지)가 되면 안 되므로 두 목록 모두
  // 마지막을 "산업·기업" 으로 고정했다. 목록 순서를 건드리면 여기서 걸린다.
  assert.equal(normalizeBucket("오늘 밤 일정", "us", "close"), "산업·기업");
  assert.equal(normalizeBucket("전일 마감", "us", "preview"), "산업·기업");
  assert.equal(normalizeBucket("지어낸분류", "us", "close"), "산업·기업");
  // 각 역할의 고유 버킷은 그대로 통과한다.
  assert.equal(normalizeBucket("전일 마감", "us", "close"), "전일 마감");
  assert.equal(normalizeBucket("오늘 밤 일정", "us", "preview"), "오늘 밤 일정");
  assert.equal(normalizeBucket("선물·프리마켓", "us", "preview"), "선물·프리마켓");
  // role 미지정(=both)은 현행 목록·현행 폴백 그대로.
  assert.equal(normalizeBucket("지어낸분류", "us"), "관심 종목 후보");
});

test("스냅샷 생성 3경로 모두 role/slot 을 실어야 한다", () => {
  // 한 경로라도 빠뜨리면 그 경로의 브리핑만 화면·메일에서 역할 라벨을 잃는다.
  const meta = { role: "close" as const, roleReason: "slot=08:00", slot: "08:00" };
  const empty = emptySnapshot("us", "2026-07-20", "실패", "2026-07-17", meta);
  assert.equal(empty.role, "close");
  assert.equal(empty.slot, "08:00");
  const holiday = holidaySnapshot("us", "2026-07-18", "2026-07-17", "주말", meta);
  assert.equal(holiday.role, "close");
  assert.equal(holiday.slot, "08:00");
  // 메타를 안 넘기면 필드가 없다 → 읽는 쪽이 effectiveRole 로 'both' 로 접는다.
  assert.equal(emptySnapshot("kr", "2026-07-20", "실패").role, undefined);
});

// ── SEC EDGAR 블록 (day-trader-skill 공시·실적 보강) ──

const SEC_DIGEST: NonNullable<StockPromptInput["sec"]> = {
  since: "2026-10-29",
  companies: [
    {
      symbol: "AAPL",
      cik: 320193,
      entity: "Apple Inc.",
      filings: [
        {
          form: "8-K",
          filingDate: "2026-10-30",
          acceptedAt: "2026-10-30T20:30:00.000Z",
          items: ["2.02", "9.01"],
          important: true,
          url: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000030/aapl-20261030.htm",
        },
      ],
      quarter: {
        periodEnd: "2026-06-27",
        fiscal: "Q3 2026",
        derived: false,
        form: "10-Q",
        filed: "2026-07-31",
        revenue: 109417000000,
        revenueYoy: 16.4,
        netIncome: 29789000000,
        netIncomeYoy: 27.1,
        epsDiluted: 2.02,
        epsYoy: 28.7,
        grossMargin: 50.1,
        operatingMargin: 32.6,
        netMargin: 27.2,
      },
      newerEarningsRelease: {
        filingDate: "2026-10-30",
        url: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000030/aapl-20261030.htm",
      },
    },
  ],
  failures: [],
};

test("buildPrompt(us) + SEC — 공시 표·실적 표·지연 경고·활용 지침을 싣는다", () => {
  const p = buildPrompt(usInput({ sec: SEC_DIGEST }));
  assert.match(p, /\[확정 공시·실적 — SEC EDGAR\]/);
  // 중요 항목 ★, 9.01(첨부서류)은 항목 열에서 뺀다
  assert.match(p, /\| AAPL \| 2026-10-30 \| 8-K \| ★실적 발표\(2\.02\) \| https:\/\/www\.sec\.gov\/Archives\//);
  assert.doesNotMatch(p, /재무제표·첨부서류\(9\.01\)/);
  // 실적 숫자는 서버가 포맷한 값 그대로
  // 증감률은 원자료 정밀도(소수 1자리) 그대로 — "+16.40%" 처럼 없는 자릿수를 꾸미지 않는다
  assert.match(p, /\| AAPL \| Q3 2026 \(2026-06-27 종료\) \| \$109\.42B \| \+16\.4% \| \$29\.79B \|/);
  assert.match(p, /\| \$2\.02 \| \+28\.7% \| 50\.1% \| 32\.6% \| 10-Q 2026-07-31 \|/);
  // 표의 분기보다 뒤에 나온 실적 발표 경고 — 직전 분기 숫자를 '방금 발표'로 인용하는 오류를 막는다
  assert.match(p, /※ AAPL: 2026-10-30 실적 발표\(8-K 2\.02\)가 위 표의 분기보다 \*\*뒤에\*\*/);
  // 원본 규칙: 공시 > 기사, 확인한 것만, 예측·매매 권유 금지
  assert.match(p, /공시가 기사보다 우선한다/);
  assert.match(p, /8-K 항목 분류만 확인됨/);
  assert.match(p, /source "SEC EDGAR"/);
  // 블록은 작성 지침보다 앞에 온다(모델이 자료를 먼저 보고 지침을 읽는다)
  assert.ok(p.indexOf("[확정 공시·실적") < p.indexOf("작성 지침:"));
});

test("buildPrompt — SEC 블록은 미국장 전용이고, 없으면 기존 프롬프트와 동일하다", () => {
  // 한국장에 실려 와도 넣지 않는다
  assert.doesNotMatch(buildPrompt(krInput({ sec: SEC_DIGEST })), /SEC EDGAR/);
  // sec 가 null(미설정·장애)이면 필드를 안 넘긴 것과 글자 하나 다르지 않다
  assert.equal(buildPrompt(usInput({ sec: null })), buildPrompt(usInput()));
  assert.doesNotMatch(buildPrompt(usInput()), /SEC EDGAR/);
});

test("buildPrompt(us) + SEC — 공시·실적이 비어도 블록은 '없음'을 명시한다", () => {
  const p = buildPrompt(
    usInput({ sec: { since: "2026-10-29", companies: [{ ...SEC_DIGEST.companies[0], filings: [], quarter: null, newerEarningsRelease: null }], failures: [] } })
  );
  assert.match(p, /\(등록 종목 중 2026-10-29 이후 제출된 8-K 공시 없음\)/);
  assert.match(p, /\(조회된 분기 실적 없음\)/);
  assert.doesNotMatch(p, /※ AAPL/);
});

test("buildPrompt: 정규장 종가를 확인 못 한 종목만 시세표 아래에 주의를 적는다", () => {
  const input = krInput();
  assert.ok(!buildPrompt(input).includes("※ 삼성전자"));
  const quotes = input.quotes.map((q, i) => (i === 0 ? { ...q, closeCaution: "정규장 종가 미확인" } : q));
  assert.ok(buildPrompt({ ...input, quotes }).includes("※ 삼성전자: 정규장 종가 미확인"));
});
