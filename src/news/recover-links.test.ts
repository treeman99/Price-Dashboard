// 링크를 비워 온 기사의 주소 되찾기(2026-12-20). 검색 결과 본문은 2026-12-16 09:00 Gemini 대화 기록의 실제 형식·문장이다.
//
// ⚠️ DB_PATH 를 임시 디렉터리로 돌린 뒤 동적 import 한다(운영 data/ 를 건드리지 않게). 모델 호출·네트워크는 스텁이다.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NewsItem } from "../../shared/types.ts";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-recover-links-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
fs.writeFileSync(path.join(tmpDir, "news-categories.json"), JSON.stringify([{ key: "quantum", label: "양자", emoji: "⚛️", color: "#000" }]));

const { recoverMissingLinks, sameOutlet } = await import("./recover-links.ts");
const { parseSearchCitations, rememberSearchCitations, searchCitations, __clearSearchCitationsForTest } = await import(
  "../util/search-citations.ts"
);
const { loadAgyRedirectHints } = await import("../util/antigravity-query.ts");
const { __setAgentQueryDepsForTest } = await import("../util/agent-query.ts");
const { __setPageTimeFetchForTest } = await import("./publish-time.ts");
const { curateNews } = await import("./curate.ts");
const { localDate } = await import("../util/date.ts");
__setPageTimeFetchForTest(async () => ({ ok: false, reason: "robots" }));

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
beforeEach(() => __clearSearchCitationsForTest());

const V = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
const SEARCH = `The search for "quantum computing news "December 15, 2026"" returned the following summary:
Key quantum computing developments and announcements from **December 15–16, 2026** include:

* **Quantinuum’s $40M Investment in Monarch Quantum:** Quantinuum announced a $40 million strategic investment in Monarch Quantum[1][2]. The partnership aims to scale the production of advanced integrated photonics[1].
* **Zapata Quantum Launches "Q-Day Clock":** Zapata Quantum released a dynamic "Q-Day Clock"[3]. Built on its Quantum Pilot platform, the tool estimates a planning date of July 1, 2030[3].
* **SQC and Maybell Infrastructure Partnership:** Silicon Quantum Computing (SQC) partnered with Maybell Quantum to deploy the ColdCloud® cryogenic cooling platform at SQC’s Sydney facility in 2027[4].

Sources:
[1] [prnewswire.com](${V}MONARCH)
[2] [dealroom.co](${V}DEALROOM)
[3] [globenewswire.com](${V}ZAPATA)
[4] [prnewswire.com](${V}SQC)

Note: Source URLs are HTTP redirects; check where they resolve if you need the direct link.`;
const transcript = (...contents: string[]) => contents.map((content) => JSON.stringify({ type: "GENERIC", content })).join("\n");

const REAL: Record<string, string> = {
  MONARCH: "https://www.prnewswire.com/news-releases/quantinuum-invests-40-million-in-monarch-quantum-302999001.html",
  DEALROOM: "https://dealroom.co/news/monarch",
  ZAPATA: "https://www.globenewswire.com/news-release/2026/12/15/zapata-q-day-clock.html",
  SQC: "https://www.prnewswire.com/news-releases/sqc-maybell-302999002.html",
  SQC2: "https://www.prnewswire.com/news-releases/sqc-maybell-302999002.html",
  LIST: "https://www.prnewswire.com/news-releases/",
};
const fetchImpl = (async (u: string | URL | Request) => {
  const to = REAL[String(u).slice(V.length)];
  return to ? new Response(null, { status: 302, headers: { location: to } }) : new Response(null, { status: 404 });
}) as typeof fetch;

function item(over: Partial<NewsItem>): NewsItem {
  return { title: "", source: "", date: "2026-12-16", summary: "", link: null, related: [], ...over } as NewsItem;
}
const SQC = item({
  title: "실리콘 양자 컴퓨팅(SQC)·메이벨 퀀텀, 내결함성 양자컴퓨터용 극저온 인프라 다년 파트너십 체결",
  source: "PR Newswire",
  summary: "호주 실리콘 양자 컴퓨팅(SQC)이 미국 메이벨 퀀텀(Maybell Quantum)과 파트너십을 체결했다. 2027년 시드니 시설에 'ColdCloud'를 배치한다.",
});

test("검색 결과 본문에서 문장과 출처를 짝짓는다", () => {
  const c = parseSearchCitations(SEARCH);
  assert.equal(c.length, 5);
  assert.deepEqual(c[0].sources.map((s) => s.domain), ["prnewswire.com", "dealroom.co"]);
  assert.match(c[4].text, /ColdCloud/);
  assert.deepEqual(parseSearchCitations("출처 없는 본문[1]"), []);
});

test("비워 온 링크를 같은 매체의 그 기사 주소로 채우고, 있던 링크는 건드리지 않는다", async () => {
  rememberSearchCitations("g", transcript(SEARCH));
  const kept = item({ title: "SQC Maybell ColdCloud", source: "PR Newswire", link: "https://example.com/given" });
  const zapata = item({ title: "자파타 퀀텀, 'Q-Day 시계(Q-Day Clock)' 출시", source: "GlobeNewswire", summary: "자파타 퀀텀(Zapata Quantum)이 Quantum Pilot 기반으로 2030년 7월 1일을 제시했다." });
  const out = await recoverMissingLinks([kept, SQC, zapata], "g", { fetchImpl });
  assert.deepEqual(out.map((i) => i.link), ["https://example.com/given", REAL.SQC, REAL.ZAPATA]);
});

test("매체가 다르거나, 겹치는 낱말이 적거나, 같은 매체의 다른 기사와 갈리면 비워 둔다", async () => {
  rememberSearchCitations("g", transcript(SEARCH));
  const other = { ...SQC, source: "Reuters" };
  const vague = item({ title: "양자 기업 소식", source: "PR Newswire", summary: "Quantum 기업들이 발표했다." });
  const both = item({ title: "Quantinuum·Monarch, SQC·Maybell 잇단 협력", source: "PR Newswire", summary: "Quantinuum, Monarch Quantum, SQC, Maybell" });
  const out = await recoverMissingLinks([other, vague, both], "g", { fetchImpl });
  assert.deepEqual(out.map((i) => i.link), [null, null, null]);
});

test("같은 기사가 검색마다 다른 경유 주소로 나와도 하나로 본다 · 목록 화면·이미 쓴 주소·못 푼 주소는 쓰지 않는다", async () => {
  const again = SEARCH.replaceAll(`${V}SQC`, `${V}SQC2`);
  rememberSearchCitations("g", transcript(SEARCH, again));
  assert.equal((await recoverMissingLinks([SQC], "g", { fetchImpl }))[0].link, REAL.SQC);
  const used = item({ title: "이미 실린 기사", source: "PR Newswire", link: REAL.SQC });
  assert.equal((await recoverMissingLinks([used, SQC], "g", { fetchImpl }))[1].link, null);
  for (const bad of ["LIST", "DEAD"]) {
    rememberSearchCitations(bad, transcript(SEARCH.replaceAll(`${V}SQC`, `${V}${bad}`)));
    assert.equal((await recoverMissingLinks([SQC], bad, { fetchImpl }))[0].link, null);
  }
});

test("검색 기록은 호출 이름표마다 따로다 — 다른 모델·다른 호출의 기록을 쓰지 않는다", async () => {
  rememberSearchCitations("gemini", transcript(SEARCH));
  assert.equal((await recoverMissingLinks([SQC], "opus", { fetchImpl }))[0].link, null);
  rememberSearchCitations("gemini", "");
  assert.equal(searchCitations("gemini").length, 0, "같은 이름표의 지난 기록은 남기지 않는다");
});

test("매체 이름과 출처 도메인 맞추기", () => {
  for (const [s, d] of [["PR Newswire", "prnewswire.com"], ["연합뉴스", "yna.co.kr"], ["AI타임스", "aitimes.com"], ["The Verge", "theverge.com"], ["지디넷코리아", "zdnet.co.kr"]])
    assert.equal(sameOutlet(s, d), true, `${s} = ${d}`);
  for (const [s, d] of [["연합뉴스", "newsis.com"], ["Reuters", "prnewswire.com"], ["머니투데이", "mk.co.kr"], ["", "yna.co.kr"]])
    assert.equal(sameOutlet(s, d), false, `${s} ≠ ${d}`);
});

test("대화 기록에서 읽어 뉴스 수집 끝까지 이어진다", async () => {
  const brain = path.join(tmpDir, "brain");
  const id = "5418703a-2d5e-4538-af83-ecee6a0cd268";
  const dir = path.join(brain, id, ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "transcript_full.jsonl"), transcript(SEARCH));
  const today = localDate();
  const run = async (_p: string, _o: unknown, _t: number, label: string) => {
    loadAgyRedirectHints(id, brain, label); // 실제로는 runAntigravityQueryText 가 호출이 끝날 때 한다
    return JSON.stringify({ categories: { quantum: [{ ...SQC, date: today }] } });
  };
  const restore = __setAgentQueryDepsForTest({ runClaude: run, runCodex: run, recordFallback: () => false, clearFallback: () => false });
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const snap = await curateNews(today, { geekNews: [] });
    assert.equal(snap.categories[0].items[0].link, REAL.SQC);
  } finally {
    globalThis.fetch = realFetch;
    restore();
  }
});
