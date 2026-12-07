// 팝업·전시 원문 날짜 확인(2026-12-07 모델 검토 권고 3) — 기간 추출·판정·robots·가져오기 회귀 테스트.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkDatesInText,
  createPoliteFetcher,
  fetchableUrl,
  findDateRanges,
  htmlToText,
  nameAnchors,
  robotsAllows,
  robotsRulesFor,
  verifyEventDates,
  applyDateCheck,
  USER_AGENT,
  type FetchOutcome,
} from "./date-verify.ts";

const TODAY = "2026-12-07";

/**
 * 실제 마크업에서 뽑은 본문 일부(네이버 블로그 'younground_/224499991978', 2026-12-07 htmlToText 결과 발췌).
 * 표("행사 기간 장소" 한 줄씩)·본문 섹션("기간 12월 5일~13일")·게시 시각("2026. 12. 1. 17:27")이 섞여 있다.
 */
const NAVER_REAL =
  "서울 핫플·팝업 2026년 12월 첫째 주 성수 팝업스토어 일정, 태연·화해·샤넬부터 주말 뷰티 팝업까지 영그라운드 영글 2026. 12. 1. 17:27 이웃추가 " +
  "12월 첫째 주 성수 팝업스토어 일정 한눈에 보기 팝업스토어 운영기간 장소 태연 NU : SPECIAL 12.1~12.7 MM성수 " +
  "서울 소셜 팝업마켓 12.3~12.6 언더스탠드에비뉴 피부랑 화해하자 12.4~12.6 MM블루 글램팜 백스테이지 12.5~12.13 스테이지 엑스 성수 " +
  "테팔 얌스토랑 12.5~12.6 카펜크레 CJ PHACT × 바닐라코 11.28~12.5 틸테이블 샤넬 홀리데이 11.21~12.31 성수이로7가길 9 " +
  "T팩토리 기억 저장소 11.21~27.1.24 T팩토리 성수 " +
  "1. 태연 정규 4집 NU : SPECIAL 팝업스토어 12월 1일 오픈한 소녀시대 태연의 정규 4집 발매 기념 팝업스토어입니다. 구분 내용 기간 12월 1일~7일 장소 MM성수 " +
  "팬클럽 전용 회차 매일 12:00~13:00 일반 예약 11월 26일 오후 8시부터 " +
  "3. 글램팜 백스테이지 인 성수 연말 모임을 앞두고 새로운 헤어스타일을 고민하고 있다면 글램팜 팝업도 추천합니다. 구분 내용 기간 12월 5일~13일 시간 매일 11";

test("기간 추출: 실측 표기(12.1~12.7 · 12월 1일~7일 · 11.21~27.1.24)를 읽고, 게시 시각·운영 시간은 기간으로 보지 않는다", () => {
  const got = findDateRanges(NAVER_REAL, TODAY).map((r) => `${r.start}~${r.end}`);
  assert.ok(got.includes("2026-12-01~2026-12-07"));
  assert.ok(got.includes("2026-12-05~2026-12-13"));
  assert.ok(got.includes("2026-11-21~2027-01-24"), "두 자리 연도 끝(27.1.24)과 해넘김");
  assert.ok(!got.some((x) => x.includes("12-01~2026-12-01")), "게시 시각 한 점은 기간이 아니다");
  assert.equal(got.filter((x) => x === "2026-12-01~2026-12-07").length, 2, "표의 12.1~12.7 과 본문 12월 1일~7일");
});

test("기간 추출: 연도 있는 표기·요일 괄호·해넘김", () => {
  const r = (t: string) => findDateRanges(t, TODAY).map((x) => `${x.start}~${x.end}`);
  assert.deepEqual(r("기간 2026.12.04 ~ 2027.02.01 장소"), ["2026-12-04~2027-02-01"]);
  assert.deepEqual(r("2026. 12. 5.(토) ~ 2027. 1. 4.(월)"), ["2026-12-05~2027-01-04"]);
  assert.deepEqual(r("2026-12-05 ~ 2026-12-31"), ["2026-12-05~2026-12-31"]);
  assert.deepEqual(r("2026년 12월 20일 ~ 1월 3일"), ["2026-12-20~2027-01-03"]);
  assert.deepEqual(r("12.28~1.4"), ["2026-12-28~2027-01-04"], "연도 없으면 오늘과 가까운 해");
  assert.deepEqual(r("가격 5,100원 · 4.5점 · 매일 10:00~20:00"), []);
});

test("이름 낱말: 일반어(팝업스토어·공식·기념·N주년·지명)는 앵커가 아니다", () => {
  assert.deepEqual(nameAnchors("기묘한 이야기 10주년 기념 공식 팝업스토어"), ["기묘한", "이야기"]);
  assert.deepEqual(nameAnchors("태연 NU : SPECIAL 팝업스토어"), ["태연", "NU", "SPECIAL"]);
  assert.deepEqual(nameAnchors("글램팜 백스테이지 인 성수"), ["글램팜", "백스테이지"]);
});

test("판정: 같은 기간이 있으면 확인, 이름 바로 뒤 기간이 다르면 원문으로 교정, 근거가 약하면 미확인", () => {
  const ev = (name: string, startDate: string | null, endDate: string | null) => ({ name, link: "x", startDate, endDate });
  assert.equal(checkDatesInText(ev("태연 NU : SPECIAL 팝업스토어", "2026-12-01", "2026-12-07"), NAVER_REAL, TODAY).status, "confirmed");
  assert.equal(checkDatesInText(ev("샤넬 홀리데이 팝업", "2026-11-21", "2026-12-31"), NAVER_REAL, TODAY).status, "confirmed");

  const wrongEnd = checkDatesInText(ev("글램팜 백스테이지 인 성수", "2026-12-05", "2026-12-20"), NAVER_REAL, TODAY);
  assert.equal(wrongEnd.status, "corrected");
  assert.equal(wrongEnd.endDate, "2026-12-13");

  const ended = checkDatesInText(ev("CJ PHACT 바닐라코 팝업", "2026-11-28", "2026-12-14"), NAVER_REAL, TODAY);
  assert.equal(ended.status, "corrected");
  assert.equal(ended.endDate, "2026-12-05", "원문상 이미 끝난 행사 → 호출부 종료 필터가 뺀다");

  const filled = checkDatesInText(ev("T팩토리 기억 저장소", null, null), NAVER_REAL, TODAY);
  assert.deepEqual([filled.status, filled.startDate, filled.endDate], ["corrected", "2026-11-21", "2027-01-24"]);

  assert.equal(checkDatesInText(ev("없는브랜드 윈터 팝업", "2026-12-01", "2026-12-31"), NAVER_REAL, TODAY).status, "unverified");
  // 첫 낱말만 있고 두 번째 낱말이 붙어 있지 않으면 그 자리를 교정 근거로 쓰지 않는다(총정리 글의 다른 행사 기간을 끌어오지 않게).
  assert.equal(checkDatesInText(ev("태연 겨울 콘서트 굿즈샵", "2026-12-20", "2026-12-24"), NAVER_REAL, TODAY).status, "unverified");
});

/**
 * 실제 마크업 발췌(SMG 스토어 블로그 'smgstore_suwon/224501135260', 2026-12-07). 첫 구현은 "부터…까지"를 못 읽고 아래
 * "사전예약 오픈 | 12/5~12/6"(예약 기간)을 행사 기간으로 '교정'해 진행 중인 팝업(12/5~12/27)을 지울 뻔했다.
 */
const SMG_REAL =
  "「주술회전 사멸회유 POP-UP」은 2026년 12월 5일(토)부터 12월 27일(일)까지, AK PLAZA 홍대 4F LIMITION과 AK PLAZA 수원 5F 팝토피아 SMG STORE에서 동시에 열려요. " +
  "12월 5일(토)~6일(일)은 사전 예약제로 운영되지만, 공식 추가 안내에 따라 12월 5일(토)에도 예약 없이 현장 방문 및 입장이 가능해요. " +
  "수원 주술회전 사멸회유 팝업 사전예약 오픈 | 12/5~12/6 네이버 예약 수원 AK 팝토피아 https://blog.naver.com/smgstore_suwon/224498248425 " +
  "수원 슈가슈가룬 팝업 일정 공개 | 12/29~1/26 수원 AK &동 5F 팝토피아 SMG STORE";

test("★ 실측 오교정 재현: '부터…까지' 기간을 읽어 확인하고, 예약 기간으로 고치지 않는다", () => {
  const ev = { name: "주술회전 사멸회유 팝업스토어 수원", link: "x", startDate: "2026-12-05", endDate: "2026-12-27" };
  assert.ok(findDateRanges(SMG_REAL, TODAY).some((r) => r.start === "2026-12-05" && r.end === "2026-12-27"));
  assert.equal(checkDatesInText(ev, SMG_REAL, TODAY).status, "confirmed");
  // 행사 기간 문장이 없어도 예약 문맥의 기간으로는 고치지 않는다.
  const onlyReservation = SMG_REAL.split("12월 5일(토)~6일(일)은")[1];
  const r = checkDatesInText({ ...ev, endDate: "2026-12-30" }, onlyReservation, TODAY);
  assert.equal(r.status, "unverified");
  // 주장한 종료일이 본문 어딘가에 있으면(표기만 못 읽은 것일 수 있다) 고치지 않는다.
  const mentioned = checkDatesInText(
    { name: "글램팜 백스테이지", link: "x", startDate: "2026-12-05", endDate: "2026-12-07" }, // 12.7 은 태연 행의 끝
    NAVER_REAL,
    TODAY
  );
  assert.equal(mentioned.status, "unverified");
});

test("판정: 이름 뒤 기간이 여럿으로 갈리면 고치지 않는다", () => {
  const text = "크리스마스 마켓 12.1~12.10 ... 크리스마스 마켓 12.15~12.25";
  const r = checkDatesInText({ name: "크리스마스 마켓", link: "x", startDate: "2026-12-01", endDate: "2026-12-31" }, text, TODAY);
  assert.equal(r.status, "unverified");
});

test("robots: 우리 이름 그룹이 없으면 * 그룹, 가장 긴 규칙, $ 끝 고정 — 네이버 모바일 블로그 실제 규칙", () => {
  const naver = [
    "User-agent: Yeti",
    "Disallow: /",
    "# BOT ACCESS FOR THE PURPOSES OF AI TRAINING AND RETRIEVAL-AUGMENTED GENERATION (RAG) IS STRICTLY PROHIBITED.",
    "User-agent: GPTBot",
    "Disallow: /",
    "User-agent: ClaudeBot",
    "Disallow: /",
    "User-agent: *",
    "Disallow: /wap/",
    "Disallow: /BuddyPostView.naver",
    "Disallow: /api/",
  ].join("\n");
  const rules = robotsRulesFor(naver);
  assert.equal(robotsAllows(rules, "/PostView.naver?blogId=a&logNo=1"), true);
  assert.equal(robotsAllows(rules, "/BuddyPostView.naver?x=1"), false);
  assert.equal(robotsAllows(rules, "/api/x"), false);

  const mine = robotsRulesFor("User-agent: *\nAllow: /\n\nUser-agent: daily-price-dashboard\nDisallow: /");
  assert.equal(robotsAllows(mine, "/a"), false, "우리 이름 그룹이 있으면 그 규칙");

  const longest = robotsRulesFor("User-agent: *\nDisallow: /events\nAllow: /events/public\nDisallow: /*.pdf$");
  assert.equal(robotsAllows(longest, "/events/public/1"), true);
  assert.equal(robotsAllows(longest, "/events/x"), false);
  assert.equal(robotsAllows(longest, "/a.pdf"), false);
  assert.equal(robotsAllows(longest, "/a.pdf?x"), true);
  assert.equal(robotsAllows(robotsRulesFor("User-agent: *\nDisallow:"), "/x"), true, "빈 Disallow 는 규칙 아님");
});

test("네이버 블로그 PC 주소는 본문이 있는 모바일 주소로 바꾼다", () => {
  assert.equal(
    fetchableUrl("https://blog.naver.com/younground_/224499991978"),
    "https://m.blog.naver.com/PostView.naver?blogId=younground_&logNo=224499991978"
  );
  assert.equal(
    fetchableUrl("https://blog.naver.com/PostView.naver?blogId=abc&logNo=123"),
    "https://m.blog.naver.com/PostView.naver?blogId=abc&logNo=123"
  );
  assert.equal(fetchableUrl("https://www.coex.co.kr/x"), "https://www.coex.co.kr/x");
});

test("HTML → 본문: 스크립트·태그·엔터티를 걷어 낸다", () => {
  assert.equal(htmlToText("<p>기간&nbsp;12.5~12.13</p><script>var x='12.1~12.2'</script>&#53;"), "기간 12.5~12.13 5");
});

type Call = { url: string; init?: RequestInit };

function fakeFetch(routes: Record<string, { status: number; body?: string; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    const r = routes[u];
    if (!r) throw new Error(`네트워크 없음: ${u}`);
    return new Response(r.body ?? "", { status: r.status, headers: r.headers ?? { "content-type": "text/html; charset=utf-8" } });
  }) as typeof fetch;
  return { impl, calls };
}

test("가져오기: robots 를 먼저 보고, 못 읽으면(403) 그 사이트에 들어가지 않는다 · 404 는 규칙 없음", async () => {
  const { impl, calls } = fakeFetch({
    "https://blocked.example/robots.txt": { status: 403 },
    "https://open.example/robots.txt": { status: 404 },
    "https://open.example/e/1": { status: 200, body: "<p>행사 12.1~12.7</p>" },
  });
  const get = createPoliteFetcher(impl);
  assert.deepEqual(await get("https://blocked.example/e/1"), { ok: false, reason: "robots" });
  assert.equal(calls.some((c) => c.url === "https://blocked.example/e/1"), false, "본문 요청 없음");
  assert.deepEqual(await get("https://open.example/e/1"), { ok: true, text: "행사 12.1~12.7" });
  const ua = new Headers(calls.find((c) => c.url === "https://open.example/e/1")!.init!.headers).get("user-agent");
  assert.equal(ua, USER_AGENT, "정직한 User-Agent");
});

test("가져오기: 옮겨 간 주소의 robots 도 확인한다", async () => {
  const { impl, calls } = fakeFetch({
    "https://a.example/robots.txt": { status: 200, body: "User-agent: *\nAllow: /" },
    "https://a.example/go": { status: 302, headers: { location: "https://b.example/private/1" } },
    "https://b.example/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /private" },
  });
  const get = createPoliteFetcher(impl);
  assert.deepEqual(await get("https://a.example/go"), { ok: false, reason: "robots" });
  assert.equal(calls.some((c) => c.url === "https://b.example/private/1"), false);
});

test("전체 확인: 같은 주소는 한 번만 가져오고, 실패한 페이지의 항목은 미확인으로 그대로 둔다", async () => {
  const fetched: string[] = [];
  const pages: Record<string, FetchOutcome> = {
    "https://m.blog.naver.com/PostView.naver?blogId=a&logNo=1": { ok: true, text: NAVER_REAL },
    "https://x.example/1": { ok: false, reason: "robots" },
  };
  const items = [
    { name: "태연 NU : SPECIAL", link: "https://blog.naver.com/a/1", startDate: "2026-12-01", endDate: "2026-12-07", period: "" },
    { name: "글램팜 백스테이지", link: "https://blog.naver.com/a/1", startDate: "2026-12-05", endDate: "2026-12-20", period: "" },
    { name: "어떤 전시", link: "https://x.example/1", startDate: "2026-12-01", endDate: "2026-12-31", period: "" },
    { name: "링크 없는 축제", link: null, startDate: null, endDate: null, period: "" },
  ];
  const { results, summary } = await verifyEventDates(items, TODAY, {
    fetchPage: async (u) => {
      fetched.push(u);
      return pages[u] ?? { ok: false, reason: "network" };
    },
    wait: async () => {},
  });
  assert.equal(fetched.length, 2, "같은 블로그 글은 한 번");
  assert.deepEqual(
    items.map((i) => results.get(i)!.status),
    ["confirmed", "corrected", "unverified", "unverified"]
  );
  assert.deepEqual([summary.confirmed, summary.corrected, summary.unverified], [1, 1, 2]);

  const fixed = applyDateCheck(items[1], results.get(items[1]));
  assert.deepEqual([fixed.startDate, fixed.endDate, fixed.period, fixed.dateCheck], ["2026-12-05", "2026-12-13", "2026.12.05~2026.12.13", "corrected"]);
  const kept = applyDateCheck(items[2], results.get(items[2]));
  assert.deepEqual([kept.endDate, kept.dateCheck], ["2026-12-31", "unverified"], "미확인은 모델 날짜 그대로");
});

test("전체 확인: 시간 예산을 넘기면 남은 페이지는 가져오지 않는다", async () => {
  let t = 0;
  const items = ["1", "2", "3"].map((n) => ({ name: `행사${n}`, link: `https://h.example/${n}`, startDate: null, endDate: null }));
  const { results } = await verifyEventDates(items, TODAY, {
    fetchPage: async () => {
      t += 100_000;
      return { ok: true, text: "" };
    },
    wait: async () => {},
    now: () => t,
    budgetMs: 150_000,
  });
  assert.deepEqual(
    items.map((i) => results.get(i)!.reason),
    ["본문에 행사 이름 없음", "본문에 행사 이름 없음", "페이지 budget"]
  );
});
