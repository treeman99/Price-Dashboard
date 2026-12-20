import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractHandle,
  cleanChannelName,
  extractChannelId,
  parseRssEntries,
  inWindow,
  fetchChannelUploadsDetailed,
  fetchUploadsForChannels,
} from "./channels.ts";

// 실제 유튜브 RSS(feeds/videos.xml) 마크업 조각 — 합성이 아니라 라이브 응답에서 캡처.
const REAL_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <yt:channelId>dUcjkyZtf-1WJyPPiETF1g</yt:channelId>
 <title>ITSub잇섭</title>
 <author><name>ITSub잇섭</name><uri>https://www.youtube.com/channel/UCdUcjkyZtf-1WJyPPiETF1g</uri></author>
 <published>2016-08-07T10:23:41+00:00</published>
 <entry>
  <id>yt:video:PwGzuBgIS9M</id>
  <yt:videoId>PwGzuBgIS9M</yt:videoId>
  <yt:channelId>UCdUcjkyZtf-1WJyPPiETF1g</yt:channelId>
  <title>요즘 유행하는 욕실 환풍기 &amp; 제습 전부 테스트</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=PwGzuBgIS9M"/>
  <author><name>ITSub잇섭</name><uri>https://www.youtube.com/channel/UCdUcjkyZtf-1WJyPPiETF1g</uri></author>
  <published>2026-07-16T11:15:14+00:00</published>
  <updated>2026-07-17T21:03:53+00:00</updated>
  <media:group>
   <media:description>이사오고서 진짜 제일 맘에 드는 가전.</media:description>
  </media:group>
 </entry>
 <entry>
  <id>yt:video:abc123XYZ_9</id>
  <yt:videoId>abc123XYZ_9</yt:videoId>
  <yt:channelId>UCdUcjkyZtf-1WJyPPiETF1g</yt:channelId>
  <title>아이폰 카메라 무음 진짜 된다?</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=abc123XYZ_9"/>
  <author><name>ITSub잇섭</name></author>
  <published>2026-07-14T09:00:00+00:00</published>
 </entry>
</feed>`;

test("parseRssEntries: 실제 마크업에서 entry만 파싱(피드 상단 채널 title은 제외)", () => {
  const vids = parseRssEntries(REAL_RSS);
  assert.equal(vids.length, 2);
  const [a, b] = vids;
  assert.equal(a.videoId, "PwGzuBgIS9M");
  assert.equal(a.channel, "ITSub잇섭");
  assert.equal(a.channelId, "UCdUcjkyZtf-1WJyPPiETF1g");
  assert.equal(a.title, "요즘 유행하는 욕실 환풍기 & 제습 전부 테스트"); // &amp; 디코드
  assert.equal(a.date, "2026-07-16"); // published → 로컬 날짜(오프셋 무관하게 날짜 부분)
  assert.equal(a.description, "이사오고서 진짜 제일 맘에 드는 가전.");
  assert.equal(b.videoId, "abc123XYZ_9");
  assert.equal(b.description, null); // media:description 없음
});

test("parseRssEntries: videoId 또는 유효 날짜 없으면 버림", () => {
  const bad = `<feed><entry><title>날짜없음</title><yt:videoId>zzz</yt:videoId></entry>
    <entry><yt:videoId>ok1</yt:videoId><published>2026-07-15T00:00:00+00:00</published></entry></feed>`;
  const vids = parseRssEntries(bad);
  assert.equal(vids.length, 1);
  assert.equal(vids[0].videoId, "ok1");
});

test("extractHandle: 괄호 핸들/일반 문자열", () => {
  assert.equal(extractHandle("찐AI (@jjin-ai-hj)"), "@jjin-ai-hj");
  assert.equal(extractHandle("테크몽 Techmong (@techmong)"), "@techmong");
  assert.equal(extractHandle("안될공학"), null);
  assert.equal(extractHandle("ITSub잇섭"), null);
});

test("cleanChannelName: 괄호/@핸들 토큰 + 가짜 @한글핸들 정규화", () => {
  assert.equal(cleanChannelName("찐AI (@jjin-ai-hj)"), "찐AI");
  assert.equal(cleanChannelName("테크몽 Techmong (@techmong)"), "테크몽 Techmong");
  assert.equal(cleanChannelName("안될공학"), "안될공학");
  // 발굴 LLM이 만든 가짜 @한글핸들 → 이름으로 되돌려 검색 가능하게
  assert.equal(cleanChannelName("@고몽여행"), "고몽여행");
  assert.equal(cleanChannelName("@원지의하루"), "원지의하루");
});

test("extractChannelId: channelId/externalId/channel 경로에서 UC… 추출", () => {
  assert.equal(extractChannelId('..."channelId":"UCdUcjkyZtf-1WJyPPiETF1g"...'), "UCdUcjkyZtf-1WJyPPiETF1g");
  assert.equal(extractChannelId('..."externalId":"UCeN2YeJcBCRJoXgzF_OU3qw"...'), "UCeN2YeJcBCRJoXgzF_OU3qw");
  assert.equal(extractChannelId("<a href=/channel/UCQNE2JmbasNYbjGAcuBiRRg>"), "UCQNE2JmbasNYbjGAcuBiRRg");
  assert.equal(extractChannelId("아무 채널ID 없음"), null);
});

test("inWindow: cutoff~today 포함 경계", () => {
  assert.ok(inWindow("2026-07-11", "2026-07-11", "2026-07-18")); // cutoff 포함
  assert.ok(inWindow("2026-07-18", "2026-07-11", "2026-07-18")); // today 포함
  assert.ok(!inWindow("2026-07-10", "2026-07-11", "2026-07-18"));
  assert.ok(!inWindow("2026-07-19", "2026-07-11", "2026-07-18"));
});

test("fetchChannelUploadsDetailed: 실패하면 이유(HTTP 상태·네트워크)를 돌려준다 — 원자료 출처 실패 기록용", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("Not Found", { status: 404 })) as typeof fetch;
    assert.deepEqual(await fetchChannelUploadsDetailed("UCx"), { ok: false, videos: [], failure: "HTTP 404" });
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    assert.deepEqual(await fetchChannelUploadsDetailed("UCx"), { ok: false, videos: [], failure: "네트워크 — fetch failed" });
    globalThis.fetch = (async () => new Response(REAL_RSS, { status: 200 })) as typeof fetch;
    const ok = await fetchChannelUploadsDetailed("UCx");
    assert.equal(ok.ok, true);
    assert.equal(ok.failure, undefined);
    assert.ok(ok.videos.length > 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── 일시 실패 재시도(2026-12-20) ──
// 실측: 보고서가 17:00 정각에 시작한 5회 모두 추천 채널 24개 중 11~17개가 HTTP 503. 같은 채널도 회차마다 성공·실패가 바뀐다(채널 문제가 아님).

function rssServer(plan: Record<string, Array<number | "throw">>) {
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const id = new URL(String(url)).searchParams.get("channel_id")!;
    const step = plan[id]?.[calls.filter((c) => c === id).length] ?? 200;
    calls.push(id);
    if (step === "throw") throw new TypeError("fetch failed");
    return new Response(step === 200 ? REAL_RSS : "x", { status: step });
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = real) };
}

test("fetchUploadsForChannels: 503·네트워크 실패만 모아 다시 부르고, 성공한 채널은 다시 부르지 않는다", async () => {
  const s = rssServer({ UCa: [503], UCb: [503, 503], UCc: ["throw"], UCd: [404, 200], UCe: [] });
  const waits: number[] = [];
  try {
    const r = await fetchUploadsForChannels(["UCa", "UCb", "UCc", "UCd", "UCe", "UCa"], {
      delaysMs: [10, 20, 30],
      wait: async (ms) => void waits.push(ms),
    });
    assert.deepEqual([...r.keys()], ["UCa", "UCb", "UCc", "UCd", "UCe"], "같은 채널은 한 번만");
    for (const id of ["UCa", "UCb", "UCc", "UCe"]) assert.equal(r.get(id)!.ok, true, id);
    assert.deepEqual(r.get("UCd"), { ok: false, videos: [], failure: "HTTP 404" }, "404 는 다시 불러도 같다");
    assert.deepEqual(waits, [10, 20], "모두 풀리면 남은 재시도는 하지 않는다");
    assert.equal(s.calls.filter((c) => c === "UCe").length, 1);
    assert.equal(s.calls.filter((c) => c === "UCd").length, 1);
    assert.equal(s.calls.filter((c) => c === "UCb").length, 3);
  } finally {
    s.restore();
  }
});

test("fetchUploadsForChannels: 끝까지 실패하면 마지막 이유를 남기고, 정상 회차에는 기다림이 없다", async () => {
  const down = rssServer({ UCa: [503, 503, 503, 503] });
  try {
    const r = await fetchUploadsForChannels(["UCa"], { delaysMs: [1, 1], wait: async () => {} });
    assert.deepEqual(r.get("UCa"), { ok: false, videos: [], failure: "HTTP 503" });
    assert.equal(down.calls.length, 3, "첫 시도 + 재시도 2번");
  } finally {
    down.restore();
  }
  const ok = rssServer({});
  try {
    let waited = 0;
    await fetchUploadsForChannels(["UCa", "UCb"], { wait: async () => void waited++ });
    assert.equal(waited, 0);
    assert.equal(ok.calls.length, 2);
  } finally {
    ok.restore();
  }
});
