import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RawCorpus } from "./gather.ts";

/**
 * 팝업/전시 탭의 타임아웃 **배선** 회귀 테스트. (배경은 src/news/curate.test.ts 주석 참고)
 */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-events-timeout-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
process.env.EVENTS_TIMEOUT_MS = "780000"; // 다른 탭·공용 값과 겹치지 않는 표식값(13분 — 운영 설정 기본값은 정수 분으로 반올림된다)
process.env.AGENT_QUERY_TIMEOUT_MS = "999000";

const { config } = await import("../config.ts");
const { __setAgentQueryDepsForTest } = await import("../util/agent-query.ts");
const { curate } = await import("./curate.ts");

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test("팝업/전시 큐레이션은 이벤트 전용 예산(eventsTimeoutMs)으로 실행한다", async () => {
  const corpus: RawCorpus = { month: "2026년 8월", popupGroups: [], venues: [], festivalGroups: [] };
  const calls: { label: string; timeoutMs: number }[] = [];
  const record = async (_prompt: string, _options: unknown, timeoutMs: number, label: string) => {
    calls.push({ label, timeoutMs });
    return "{}"; // 파싱만 통과 — 팝업·전시·축제 모두 0건이라 후처리에 네트워크가 없다
  };
  const restore = __setAgentQueryDepsForTest({
    runClaude: record,
    runCodex: record,
    recordFallback: () => false,
    clearFallback: () => false,
  });
  try {
    await curate(corpus, "2026-08-02");
  } finally {
    restore();
  }

  assert.equal(calls.length, 1);
  assert.equal(calls[0].label, "팝업/전시 큐레이션");
  assert.equal(calls[0].timeoutMs, config.eventsTimeoutMs);
  // 표식값 그대로여야 한다 = 공용 999_000(agentQueryTimeoutMs)이 아니라 이벤트 값이 배선됐다.
  assert.equal(calls[0].timeoutMs, 780_000);
});

test("★ 날짜 확인은 모델이 아니라 코드가 한다: 프롬프트·도구에 셸이 없고, 원문 기간으로 고쳐 끝난 행사를 뺀다(2026-12-07)", async () => {
  const { __setDateVerifyFetchForTest } = await import("./date-verify.ts");
  const A = "https://blog.naver.com/younground_/224499991978";
  const B = "https://blog.naver.com/other/1";
  const corpus: RawCorpus = {
    month: "2026년 12월",
    popupGroups: [
      {
        label: "성수 팝업",
        items: [
          { title: "12월 첫째 주 성수 팝업스토어 일정", description: "", link: A },
          { title: "성수 팝업 모음", description: "", link: B },
        ] as never,
      },
    ],
    venues: [],
    festivalGroups: [],
  };
  const popup = (name: string, startDate: string, endDate: string, link: string) => ({
    name,
    region: "성수",
    period: `${startDate}~${endDate}`,
    startDate,
    endDate,
    summary: "요약",
    link,
    category: null,
  });
  const reply = JSON.stringify({
    popups: [
      popup("글램팜 백스테이지 인 성수", "2026-12-05", "2026-12-20", A), // 원문 12.5~12.13 → 교정
      popup("CJ PHACT 바닐라코 팝업", "2026-11-28", "2026-12-14", A), // 원문 11.28~12.5 → 이미 끝남 → 제외
      popup("태연 NU : SPECIAL 팝업스토어", "2026-12-01", "2026-12-07", A), // 원문과 같음 → 확인
      popup("어떤 겨울 팝업", "2026-12-01", "2026-12-31", B), // 페이지 못 읽음 → 그대로
    ],
    exhibitions: { venues: [] },
    festivals: [],
    notes: null,
  });
  const calls: { prompt: string; options: { tools?: unknown; allowedTools?: unknown; systemPrompt?: unknown } }[] = [];
  const record = async (prompt: string, options: unknown) => {
    calls.push({ prompt, options: options as (typeof calls)[number]["options"] });
    return reply;
  };
  const restoreAgent = __setAgentQueryDepsForTest({
    runClaude: record,
    runCodex: record,
    recordFallback: () => false,
    clearFallback: () => false,
  });
  const fetched: string[] = [];
  const restoreFetch = __setDateVerifyFetchForTest(async (u) => {
    fetched.push(u);
    if (u.includes("younground_")) {
      return {
        ok: true,
        text:
          "운영기간 장소 태연 NU : SPECIAL 12.1~12.7 MM성수 글램팜 백스테이지 12.5~12.13 스테이지 엑스 성수 " +
          "CJ PHACT × 바닐라코 11.28~12.5 틸테이블",
      };
    }
    return { ok: false, reason: "robots" };
  });
  let snap;
  try {
    snap = await curate(corpus, "2026-12-07");
  } finally {
    restoreFetch();
    restoreAgent();
  }

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options.tools, ["WebSearch", "WebFetch"], "Bash 를 열지 않는다");
  assert.deepEqual(calls[0].options.allowedTools, ["WebSearch", "WebFetch"]);
  assert.doesNotMatch(calls[0].prompt, /insane-engine|Bash/);
  assert.doesNotMatch(String(calls[0].options.systemPrompt), /insane-engine|Bash/);
  assert.equal(fetched.length, 2, "같은 글은 한 번만 가져온다");

  const by = Object.fromEntries(snap.popups.map((p) => [p.name, p]));
  assert.deepEqual(Object.keys(by).sort(), ["글램팜 백스테이지 인 성수", "어떤 겨울 팝업", "태연 NU : SPECIAL 팝업스토어"].sort());
  const glam = by["글램팜 백스테이지 인 성수"];
  assert.deepEqual([glam.endDate, glam.period, glam.dateCheck, glam.tag], ["2026-12-13", "2026.12.05~2026.12.13", "corrected", "종료임박"]);
  assert.equal(by["태연 NU : SPECIAL 팝업스토어"].dateCheck, "confirmed");
  assert.deepEqual([by["어떤 겨울 팝업"].endDate, by["어떤 겨울 팝업"].dateCheck], ["2026-12-31", "unverified"]);
});
