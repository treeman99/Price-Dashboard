import { getTabSettings, tabTimeoutMs } from "../settings/tab-settings.ts";
import { log } from "../util/log.ts";
import { runAgentQueryText } from "../util/agent-query.ts";
import { getAgentModel } from "../util/model-store.ts";
import { applyDateCheck, logVerifySummary, verifyEventDates, type DateCheckResult } from "./date-verify.ts";
import { MANDATORY_VENUES, type RawCorpus, type RawGroup } from "./gather.ts";
import type {
  EventsSnapshot,
  PopupItem,
  ExhibitionItem,
  FestivalItem,
  VenueGroup,
  EventTag,
} from "../../shared/types.ts";
import { titleKey } from "../../shared/events.ts";

const REGIONS = [
  // 서울
  "성수", "홍대", "여의도", "강남", "잠실", "명동", "한남", "이태원", "연남", "압구정", "삼성동", "더현대",
  // 경기
  "판교", "분당", "수원", "광교", "일산", "하남", "스타필드", "고양", "용인", "안양", "성남", "동탄",
];

// 서울/경기 한정용 비수도권 지역 키워드(이 단어가 들어간 행사는 제외).
// ※ 오탐 위험 단어는 제외: 세종(세종문화회관=서울), 진주(보석/명화), 양산(우산), 구미(구미호) 등.
const NON_CAPITAL_REGIONS = [
  "부산", "대구", "인천", "광주", "대전", "울산",
  "강원", "춘천", "강릉", "속초", "원주",
  "청주", "충주", "천안", "아산",
  "전주", "군산", "익산", "여수", "순천", "목포",
  "포항", "경주", "안동",
  "창원", "김해", "통영", "거제",
  "제주", "서귀포",
];

/**
 * 행사 텍스트가 서울/경기 권역인지 판별. 비수도권 키워드가 하나라도 있으면 제외.
 * ※ "더현대 대구", "스타필드 부산"처럼 백화점/몰 브랜드는 전국 지점이 있어 지역 신호로 쓸 수 없다.
 *   따라서 수도권 브랜드명으로 구제하지 않고, 비수도권 지명이 있으면 단순 제외한다.
 */
function isCapitalArea(text: string): boolean {
  return !NON_CAPITAL_REGIONS.some((r) => text.includes(r));
}

function dedupe<T extends { link: string | null; title?: string; name?: string }>(arr: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of arr) {
    const key = (x.link || "") + "|" + (x.title || x.name || "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(x);
  }
  return out;
}

function guessRegion(text: string): string {
  for (const r of REGIONS) if (text.includes(r)) return r;
  return "기타";
}

function flat(groups: RawGroup[]): { title: string; description: string; link: string }[] {
  return groups.flatMap((g) => g.items);
}

// ── 폴백: 네이버 검색 원본을 그대로 구조화 ──
function rawSnapshot(corpus: RawCorpus, date: string): EventsSnapshot {
  // 폴백은 검색 원본이라 날짜를 알 수 없음 → startDate/endDate null, tag null (필터/배지 불가)
  const popups: PopupItem[] = dedupe(flat(corpus.popupGroups))
    .filter((it) => isCapitalArea(it.title + " " + it.description))
    .slice(0, 24)
    .map((it) => ({
      name: it.title,
      region: guessRegion(it.title + it.description),
      period: "",
      startDate: null,
      endDate: null,
      summary: it.description,
      link: it.link,
      category: null,
      tag: null as EventTag,
    }));

  const venues: VenueGroup[] = corpus.venues.map((v) => ({
    name: v.venue,
    items: dedupe(flat(v.groups))
      .slice(0, 6)
      .map((it) => ({
        title: it.title,
        venue: v.venue,
        period: "",
        startDate: null,
        endDate: null,
        summary: it.description,
        link: it.link,
        tag: null as EventTag,
      })),
  }));

  // 축제는 전국 대상이라 지역 필터를 적용하지 않는다.
  const festivals: FestivalItem[] = dedupe(flat(corpus.festivalGroups))
    .slice(0, 12)
    .map((it) => ({
      name: it.title,
      region: guessRegion(it.title + it.description),
      period: "",
      startDate: null,
      endDate: null,
      summary: it.description,
      link: it.link,
      tag: null as EventTag,
    }));

  return {
    date,
    updatedAt: new Date().toISOString(),
    source: "naver-raw",
    popups,
    exhibitions: { venues },
    festivals,
    notes: "네이버 검색 결과 원본 (AI 큐레이션 실패 또는 비활성)",
  };
}

// ── 프롬프트용 코퍼스 직렬화 (간결하게) ──
function corpusToText(corpus: RawCorpus): string {
  const lines: string[] = [];
  const dump = (label: string, items: { title: string; description: string; link: string }[]) => {
    lines.push(`\n### ${label}`);
    items.slice(0, 10).forEach((it) => {
      lines.push(`- ${it.title} | ${it.description} | ${it.link}`);
    });
  };
  lines.push("## 팝업스토어 검색결과");
  corpus.popupGroups.forEach((g) => dump(g.label, g.items));
  lines.push("\n## 전시장별 검색결과");
  corpus.venues.forEach((v) => v.groups.forEach((g) => dump(g.label, g.items)));
  lines.push("\n## 전국 축제 검색결과");
  corpus.festivalGroups.forEach((g) => dump(g.label, g.items));
  return lines.join("\n");
}

function buildPrompt(corpus: RawCorpus, today: string): string {
  return `너는 한국 팝업스토어·전시 큐레이터다. 아래 네이버 검색 결과(제목 | 설명 | 링크)는 단서일 뿐,
대부분 블로그 "총정리/모음" 글이고 **날짜·내용이 부정확**하다. 절대 스니펫의 날짜를 그대로 믿지 마라.
WebSearch/WebFetch로 **실제 원문·공식 페이지를 직접 열어 검증**한 뒤 "행사 리스트"를 만들어라.
기준 시점: ${corpus.month}. **오늘 날짜: ${today}**.

추출 규칙:
1. 제목은 블로그 글 제목이 아니라 **실제 행사의 정식 명칭**. (예: "톰브라운 팝업스토어", "2026 서울국제도서전")
2. **하나의 글/링크에 여러 행사가 있으면 그 행사들을 모두 개별 항목으로 추출**한다. 한 개만 뽑지 말 것.
3. **같은 행사는 하나로 합친다**(행사명+장소+기간 동일).
4. "총정리/모음/추천/TOP/가볼만한곳" 묶음 글 자체는 행사가 아니므로 출력하지 않는다.
5. 각 행사 startDate/endDate를 "YYYY-MM-DD"로(연도 모르면 ${corpus.month.slice(0, 4)} 가정). **반드시 일(day)까지** 정확히. 일자를 확인 못하면 null(월만 알아도 1일로 추측해 채우지 마라).
   - period는 화면 표시용이며 startDate/endDate와 **일관**되게, 일자까지 적는다. 예) "6.25~7.1", "2026.06.25~2026.07.01".
   - **"2026.06~", "6월 중", "2026.06" 처럼 월만 적힌 모호한 표기 금지.** 일자를 모르면 period도 비우거나("") 일자를 알아낸 뒤 적는다.
6. **이미 종료된 행사(endDate < ${today})는 출력하지 마라.** 진행 중이거나 시작 예정인 것만.
7. **팝업은 서울·경기(수도권)만** 대상. 지역: 서울(성수/홍대/여의도/강남/잠실 등)+경기(판교/분당/수원/광교/일산/하남 스타필드/용인 등). 경기 누락 금지.
   **부산·대구·인천·광주·대전·울산·강원·충청·전라·경상·제주 등 서울/경기 외 지역의 팝업은 절대 포함하지 마라.** 장소가 불명확하면 제외.
8. 전시는 다음 전시장 섹션을 모두 포함(없으면 빈 배열): ${MANDATORY_VENUES.join(", ")}. 그 외 전시는 출력하지 않는다.
   ※ 수원컨벤션센터(광교, SCC)와 수원메쎄(권선구, SUWON MESSE)는 **서로 다른 전시장**이니 섞지 말 것.
9. **축제(festivals)는 대한민국 전역**이 대상이다. 지역 제한 없음(서울/경기뿐 아니라 지방 축제도 포함). 꽃축제·빛축제·먹거리·음악·지역문화 등 실제 개최되는 축제만.
   region에는 개최지를 구체적으로(예: "전남 함평", "경남 진해", "서울 여의도").
10. summary는 한 줄. 팝업 최대 20, 전시장별 최대 8, 축제 최대 12. 실제 행사만, 중복 없이.

검증 강도(중요):
- **팝업**: 검색 단서에서 **적극적으로 많이 추출**하라(최대 20개). 팝업은 공식 페이지 확인이 어려우니 WebFetch 검증을 강제하지 않는다.
  - 다만 **정확한 시작·종료 일자(day)는 최대한 알아내라.** 스니펫에 "6.25~7.1", "6/25-7/1" 등 일자가 보이면 그대로 반영하고, 월만 보이면 WebSearch/WebFetch로 일자를 확인해 본다.
  - 그래도 일자를 못 구하면 startDate/endDate/period를 null·""로 두되 **행사 자체는 버리지 마라.** (월만 추측해서 채우지 말 것)
- **전시(전시장별)**: 날짜가 중요하므로 가능하면 WebSearch/WebFetch로 공식 페이지를 열어 시작/종료일을 검증한다.
  공식 일정 페이지 예: 코엑스 https://www.coex.co.kr , 세텍 https://www.setec.or.kr , 킨텍스 https://www.kintex.com , 수원컨벤션센터 https://www.scc.or.kr , 수원메쎄 https://www.suwonmesse.com.
  스니펫 날짜와 공식 날짜가 다르면 **공식 날짜를 따른다**.
- **축제(festivals)**: 전국 대상. 날짜가 불명확하면 startDate/endDate만 null로 두고 행사 자체는 버리지 마라.
- **link**: 도메인 루트(예: https://www.coex.co.kr)만 아는 경우엔 link를 null로 둬도 된다(서버가 출처 링크를 자동 보정함).
  임의의 URL은 절대 지어내지 마라.
- tag 는 서버가 날짜로 자동 계산하니 출력하지 말 것.
- link 에는 **날짜를 확인한 그 페이지**를 적는다. 서버가 그 페이지에서 행사 이름 옆 기간을 다시 확인해, 다르면 원문 기간으로 고치고
  이미 끝났으면 뺀다.

검색 단서:
${corpusToText(corpus)}

검증을 마친 뒤, 반드시 아래 JSON만 출력(다른 텍스트 없이):
{"popups":[{"name":string,"region":string,"period":string,"startDate":string|null,"endDate":string|null,"summary":string,"link":string|null,"category":string|null}],
"exhibitions":{"venues":[{"name":string,"items":[{"title":string,"venue":string,"period":string,"startDate":string|null,"endDate":string|null,"summary":string,"link":string|null}]}]},
"festivals":[{"name":string,"region":string,"period":string,"startDate":string|null,"endDate":string|null,"summary":string,"link":string|null}],
"notes":string|null}`;
}

// ── 링크 검증: 환각/무관 URL 차단 ──
// 허용: 코퍼스(실제 수집된 검색결과)에 있던 링크 OR 공식 전시장/예매 도메인
const OFFICIAL_LINK_DOMAINS = [
  "coex.co.kr", "kintex.com", "setec.or.kr", "scc.or.kr", "suwonmesse.com",
  "interpark.com", "ticketlink.co.kr", "yes24.com", "ticket.melon.com",
];

function normUrl(u: string): string {
  try {
    const url = new URL(u.trim());
    return (url.hostname.replace(/^www\./, "") + url.pathname.replace(/\/+$/, "")).toLowerCase();
  } catch {
    return u.trim().toLowerCase().replace(/\/+$/, "");
  }
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

interface CorpusItem {
  title: string;
  description: string;
  link: string;
}

function collectCorpusItems(corpus: RawCorpus): CorpusItem[] {
  const out: CorpusItem[] = [];
  const add = (items: CorpusItem[]) => items.forEach((it) => it.link && out.push(it));
  corpus.popupGroups.forEach((g) => add(g.items));
  corpus.venues.forEach((v) => v.groups.forEach((g) => add(g.items)));
  corpus.festivalGroups.forEach((g) => add(g.items));
  return out;
}

const STOPWORDS = new Set([
  "팝업", "팝업스토어", "스토어", "전시", "전시회", "展", "박람회", "페어", "store", "popup",
  "in", "the", "and", "2026", "2025", "서울", "경기",
]);

function hasPath(u: string): boolean {
  try {
    return new URL(u).pathname.replace(/\/+$/, "").length > 0;
  } catch {
    return false;
  }
}

// 링크로 인정할 신뢰 도메인(블로그/카페/SNS/공식·예매/공공). 그 외(랜덤 도메인)는 거른다.
const REPUTABLE_DOMAIN_SUFFIXES = [
  "naver.com", "naver.me", "tistory.com", "daum.net", "brunch.co.kr", "blog.me",
  "instagram.com", "facebook.com",
  "coex.co.kr", "kintex.com", "setec.or.kr", "scc.or.kr", "suwonmesse.com",
  "interpark.com", "ticketlink.co.kr", "yes24.com", "melon.com", "ticketbay.co.kr",
  ".go.kr", ".or.kr",
];

function reputableHost(host: string): boolean {
  if (!host) return false;
  return REPUTABLE_DOMAIN_SUFFIXES.some((s) =>
    s.startsWith(".") ? host.endsWith(s) : host === s || host.endsWith("." + s)
  );
}

/** 링크 인정 조건: 신뢰 도메인 + 실제 경로 보유 */
function acceptableLink(link: string | null): boolean {
  return !!link && reputableHost(hostOf(link)) && hasPath(link);
}

/** 행사명에서 식별 토큰(브랜드/고유명) 추출 */
function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

/** 행사명을 검색결과(코퍼스)에 매칭해 실제 출처 링크를 찾는다. 가장 식별력 높은 토큰이 포함된 항목 우선. */
function matchCorpusLink(name: string, items: CorpusItem[]): string | null {
  const tokens = nameTokens(name);
  if (!tokens.length) return null;
  const key = tokens.slice().sort((a, b) => b.length - a.length)[0]; // 가장 긴 토큰(보통 고유명)
  let best: string | null = null;
  let bestScore = 0;
  for (const it of items) {
    if (!acceptableLink(it.link)) continue; // 잡 도메인/루트 링크는 후보 제외
    const hay = (it.title + " " + it.description).toLowerCase();
    if (!hay.includes(key)) continue; // 핵심 토큰 없으면 무관으로 간주
    let score = 0;
    for (const t of tokens) if (hay.includes(t)) score++;
    if (score > bestScore) {
      bestScore = score;
      best = it.link;
    }
  }
  return best;
}

// 전시장 정식명 ↔ LLM이 돌려준 전시장명 매칭용 키워드(수원컨벤션센터/수원메쎄 충돌 방지)
const VENUE_KEYWORDS: Record<string, string[]> = {
  코엑스: ["코엑스", "coex"],
  세텍: ["세텍", "setec", "학여울"],
  킨텍스: ["킨텍스", "kintex"],
  수원컨벤션센터: ["수원컨벤션", "컨벤션센터", "scc", "광교"],
  수원메쎄: ["수원메쎄", "메쎄", "메세", "messe"],
};

function matchVenue(llmName: string, canonical: string): boolean {
  const hay = llmName.toLowerCase();
  const kws = VENUE_KEYWORDS[canonical] ?? [canonical];
  return kws.some((k) => hay.includes(k.toLowerCase()));
}

/**
 * 행사 링크 결정(서버 주도). 우선순위:
 * 1) LLM 링크가 실제 코퍼스 링크면 사용
 * 2) LLM 링크가 공식 전시장 도메인 + 구체 경로(루트 아님)면 사용
 * 3) 행사명을 코퍼스에 매칭해 실제 출처 링크 부여
 * 4) 없으면 null (링크 없이 표시)
 */
function resolveLink(
  name: string,
  llmLink: string | null,
  corpusLinks: Set<string>,
  corpusItems: CorpusItem[]
): string | null {
  let cand: string | null = null;
  if (llmLink && corpusLinks.has(normUrl(llmLink))) {
    cand = llmLink; // LLM이 고른 실제 출처
  } else if (llmLink) {
    const h = hostOf(llmLink);
    if (OFFICIAL_LINK_DOMAINS.some((d) => h === d || h.endsWith("." + d)) && hasPath(llmLink)) {
      cand = llmLink; // 공식 전시장 구체 페이지
    }
  }
  if (!cand) cand = matchCorpusLink(name, corpusItems); // 행사명↔검색결과 매칭
  // 최종 관문: 신뢰 도메인 + 경로 있는 링크만 통과(잡/루트 링크 제거)
  return acceptableLink(cand) ? cand : null;
}

/** 날짜 기준 상태 계산 + 종료 행사 제외용 헬퍼 */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

/** endDate가 오늘보다 과거면 종료된 행사 */
function isEnded(endDate: string | null, today: string): boolean {
  return !!endDate && endDate < today;
}

/** 날짜로 태그 계산: 시작 전→예정, 7일내 종료→종료임박, 그 외 null */
function computeTag(startDate: string | null, endDate: string | null, today: string): EventTag {
  if (startDate && startDate > today) return "예정";
  if (endDate && endDate >= today && daysBetween(today, endDate) <= 7) return "종료임박";
  return null;
}

/** 제목 기준 중복 제거 (LLM 누락 대비 안전장치) */
function dedupeByTitle<T>(arr: T[], getTitle: (x: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of arr) {
    const k = titleKey(getTitle(x));
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

function extractJson(text: string): unknown {
  const s = text.indexOf("{");
  const e = text.lastIndexOf("}");
  if (s === -1 || e <= s) throw new Error("JSON 미발견");
  return JSON.parse(text.slice(s, e + 1));
}

/**
 * 원문 날짜 확인(date-verify.ts)을 돌려 항목 → 결과를 돌려준다. 설정이 꺼졌거나 단계가 통째로 실패하면 빈 Map(지금 결과 그대로).
 */
async function checkEventDates(
  entries: { item: object; name: string }[],
  date: string
): Promise<Map<object, DateCheckResult>> {
  const out = new Map<object, DateCheckResult>();
  if (!getTabSettings().events.verifyDates || !entries.length) return out;
  try {
    const wrapped = entries.map((e) => {
      const it = e.item as { link: string | null; startDate: string | null; endDate: string | null };
      return { ref: e.item, name: e.name, link: it.link, startDate: it.startDate, endDate: it.endDate };
    });
    const { results, summary } = await verifyEventDates(wrapped, date);
    for (const w of wrapped) {
      const r = results.get(w);
      if (!r) continue;
      out.set(w.ref, r);
      if (r.status === "corrected") log.info(`팝업/전시 날짜 교정: ${w.name} — ${r.reason} · ${w.link}`);
    }
    logVerifySummary("팝업/전시", summary);
  } catch (e) {
    log.warn(`팝업/전시 원문 날짜 확인 실패 → 모델 날짜 그대로 진행: ${(e as Error).message}`);
  }
  return out;
}

/**
 * RawCorpus → EventsSnapshot. Agent SDK LLM 큐레이션(실제 행사 추출·중복제거·검수).
 * 명시적 키가 없어도 Claude Code 로그인 자격증명으로 동작하며, 실패 시에만 원본 폴백.
 */
export async function curate(corpus: RawCorpus, date: string): Promise<EventsSnapshot> {
  try {
    // 2026-12-07: 예전엔 엔진이 있으면 Bash 를 열고 "insane-engine 으로 우회 fetch 하라"고 시켰지만, 공용 모델인 Codex 는
    // 셸 명령을 금지해 한 번도 실행되지 않았다(검토 8회 중 0회). 날짜 확인은 수집 뒤 코드(date-verify.ts)가 모델과 무관하게 한다.
    const finalText = await runAgentQueryText(
      buildPrompt(corpus, date),
      {
        // 실제 원문·공식 페이지를 열어 날짜/내용 검증.
        // tools = 가용 도구 제한(그 외 차단 — 외부 페이지 프롬프트 인젝션 방어), allowedTools = 무프롬프트 허용
        tools: ["WebSearch", "WebFetch"],
        allowedTools: ["WebSearch", "WebFetch"],
        permissionMode: "bypassPermissions",
        settingSources: [],
        model: getAgentModel(), // 대시보드에서 고른 수집·큐레이션 공통 모델
        maxTurns: 40,
        systemPrompt:
          "너는 꼼꼼한 팝업/전시 큐레이터다. 스니펫을 믿지 말고 WebSearch/WebFetch로 실제 날짜를 검증하고, 이미 종료된 행사는 제외한 뒤, 실제 개별 행사를 중복 없이 추려 마지막에 지정된 JSON 한 개만 출력한다.",
      },
      // 팝업/전시 전용 예산(기본 20분). 예전엔 공용 `agentQueryTimeoutMs`(60분)를 썼다.
      //
      // 실측(완료 로그 n=7): 중앙 329초 · 최대 422초. 이 탭은 스니펫을 믿지 않고 행사마다
      // 원문을 열어 날짜를 검증하므로(WebFetch 20회대) 정상 소요가 5~7분으로 뉴스·유튜브보다
      // 길다. 그래도 20분이면 최대치의 3배다. 60분이 실제로 태운 값이다(로그 시각은 UTC):
      // 10:00 KST 슬롯의 catch-up 이 01:18Z 에 시작해 3600초를 꽉 채우고 02:18Z 에 타임아웃 →
      // 원본 폴백(naver-raw). 결국 그날 LLM 결과는 두 번째 catch-up 이 도는 12:44 KST 에야 나왔다.
      tabTimeoutMs("eventsMin"),
      "팝업/전시 큐레이션"
    );
    if (!finalText) return rawSnapshot(corpus, date);

    const p = extractJson(finalText) as any;
    const corpusItems = collectCorpusItems(corpus);
    const corpusLinks = new Set(corpusItems.map((it) => normUrl(it.link)));

    // 1) 모델 결과 정규화 + 출처 링크 보정. 링크가 없으면 표시하지 않는다(출처(보기) 링크 필수).
    const venuesIn: VenueGroup[] = Array.isArray(p?.exhibitions?.venues) ? p.exhibitions.venues : [];
    const venueCands = MANDATORY_VENUES.map((name) => {
      const found = venuesIn.find((v) => v?.name && matchVenue(String(v.name), name));
      const items: ExhibitionItem[] = Array.isArray(found?.items)
        ? found!.items
            .map(normExhibition(name, date))
            .map((e) => ({ ...e, link: resolveLink(e.title, e.link, corpusLinks, corpusItems) }))
            .filter((e) => e.link != null)
        : [];
      return { name, items };
    });
    const popupCands: PopupItem[] = (Array.isArray(p?.popups) ? p.popups : [])
      .map(normPopup(date))
      .map((e: PopupItem) => ({ ...e, link: resolveLink(e.name, e.link, corpusLinks, corpusItems) }))
      .filter((e: PopupItem) => e.link != null)
      .filter((e: PopupItem) => isCapitalArea(`${e.name} ${e.region} ${e.summary}`));
    const festivalCands: FestivalItem[] = (Array.isArray(p?.festivals) ? p.festivals : [])
      .map(normFestival(date))
      .map((e: FestivalItem) => ({ ...e, link: resolveLink(e.name, e.link, corpusLinks, corpusItems) }))
      .filter((e: FestivalItem) => e.link != null);

    // 2) 원문 날짜 확인(대시보드 '종료 날짜 검증' 설정). 모델과 무관하게 코드가 링크 페이지에서 행사 이름 옆 기간을 다시 본다.
    //    확인 못 한 항목은 그대로 둔다(fail-open) — 이 단계가 통째로 실패해도 지금까지의 결과로 진행한다.
    const checks = await checkEventDates(
      [
        ...popupCands.map((item) => ({ item, name: item.name })),
        ...venueCands.flatMap((v) => v.items.map((item) => ({ item, name: item.title }))),
        ...festivalCands.map((item) => ({ item, name: item.name })),
      ],
      date
    );
    const fix = <T extends { startDate: string | null; endDate: string | null; period: string; tag: EventTag }>(e: T): T => {
      const next = applyDateCheck(e, checks.get(e));
      return next === e ? e : { ...next, tag: computeTag(next.startDate, next.endDate, date) };
    };

    // 3) 종료 제외 → 중복 제거 → 상한. 필수 전시장은 빈 섹션으로라도 채운다.
    const venues: VenueGroup[] = venueCands.map(({ name, items }) => ({
      name,
      items: dedupeByTitle(
        items.map(fix).filter((e) => !isEnded(e.endDate, date)),
        (x) => x.title
      ).slice(0, 8),
    }));

    const popups = dedupeByTitle(
      popupCands.map(fix).filter((e) => !isEnded(e.endDate, date)),
      (x: PopupItem) => x.name
    ).slice(0, 20);

    // 축제는 전국 대상이라 수도권 필터를 적용하지 않는다.
    const festivals = dedupeByTitle(
      festivalCands.map(fix).filter((e) => !isEnded(e.endDate, date)),
      (x: FestivalItem) => x.name
    ).slice(0, 12);

    const snapshot: EventsSnapshot = {
      date,
      updatedAt: new Date().toISOString(),
      source: "llm",
      popups,
      exhibitions: { venues },
      festivals,
      notes: p?.notes ? String(p.notes) : null,
    };
    log.info(
      `이벤트 큐레이션(LLM) 완료 — 팝업 ${snapshot.popups.length}, 전시장 ${venues.reduce((a, v) => a + v.items.length, 0)}, 축제 ${snapshot.festivals.length}`
    );
    return snapshot;
  } catch (e) {
    log.warn(`이벤트 큐레이션 실패 → 원본 폴백: ${(e as Error).message}`);
    return rawSnapshot(corpus, date);
  }
}

function normDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  return m ? v.trim() : null;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * period 문자열에서 시작/종료일 파싱.
 * **일(day)까지 명시된 경우에만** 날짜를 반환한다. 월까지만 알 수 있으면(예: "2026.06~")
 * 캘린더에 넣을 수 없는 부정확한 날짜이므로 null을 돌려준다(→ 캘린더 추가 버튼이 뜨지 않음).
 * 예) "6.25~7.1" → 2026-06-25 / 2026-07-01,  "2026.06.24" → 2026-06-24 / 2026-06-24,
 *     "2026.06" → null / null,  "2026.06.20~07" → 2026-06-20 / null(종료 일자 미상)
 * 연도가 없으면 fallbackYear를 사용한다.
 */
function parsePeriod(period: string, fallbackYear: number): { start: string | null; end: string | null } {
  if (!period) return { start: null, end: null };
  const parts = period.split(/[~∼〜\-–—]/).map((s) => s.trim()).filter(Boolean);
  const parseOne = (s: string): string | null => {
    const nums = (s.match(/\d+/g) ?? []).map(Number);
    if (!nums.length) return null;
    // 첫 숫자가 4자리면 연도, 아니면 fallbackYear
    let year = fallbackYear;
    let rest = nums;
    if (nums[0] >= 1900) {
      year = nums[0];
      rest = nums.slice(1);
    }
    // 월·일이 모두 있어야 정확한 날짜로 인정(일이 없으면 부정확 → null)
    if (rest.length < 2) return null;
    const mo = rest[0];
    const day = rest[1];
    if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
    return `${year}-${pad(mo)}-${pad(day)}`;
  };
  if (parts.length === 1) {
    const d = parseOne(parts[0]);
    return { start: d, end: d };
  }
  return { start: parseOne(parts[0]), end: parseOne(parts[parts.length - 1]) };
}

/** startDate/endDate가 null이면 period에서 보완 */
function fillDates(
  startDate: string | null,
  endDate: string | null,
  period: string,
  fallbackYear: number
): { startDate: string | null; endDate: string | null } {
  if (startDate && endDate) return { startDate, endDate };
  const parsed = parsePeriod(period, fallbackYear);
  return {
    startDate: startDate ?? parsed.start,
    endDate: endDate ?? parsed.end,
  };
}

function normPopup(today: string) {
  const fy = Number(today.slice(0, 4));
  return (r: any): PopupItem => {
    const period = String(r?.period ?? "");
    const { startDate, endDate } = fillDates(normDate(r?.startDate), normDate(r?.endDate), period, fy);
    return {
      name: String(r?.name ?? "").slice(0, 120),
      region: String(r?.region ?? "기타"),
      period,
      startDate,
      endDate,
      summary: String(r?.summary ?? ""),
      link: r?.link ? String(r.link) : null,
      category: r?.category ? String(r.category) : null,
      tag: computeTag(startDate, endDate, today),
    };
  };
}

function normExhibition(defaultVenue: string, today: string) {
  const fy = Number(today.slice(0, 4));
  return (r: any): ExhibitionItem => {
    const period = String(r?.period ?? "");
    const { startDate, endDate } = fillDates(normDate(r?.startDate), normDate(r?.endDate), period, fy);
    return {
      title: String(r?.title ?? "").slice(0, 140),
      venue: String(r?.venue ?? defaultVenue),
      period,
      startDate,
      endDate,
      summary: String(r?.summary ?? ""),
      link: r?.link ? String(r.link) : null,
      tag: computeTag(startDate, endDate, today),
    };
  };
}

function normFestival(today: string) {
  const fy = Number(today.slice(0, 4));
  return (r: any): FestivalItem => {
    const period = String(r?.period ?? "");
    const { startDate, endDate } = fillDates(normDate(r?.startDate), normDate(r?.endDate), period, fy);
    return {
      name: String(r?.name ?? "").slice(0, 140),
      region: String(r?.region ?? "전국"),
      period,
      startDate,
      endDate,
      summary: String(r?.summary ?? ""),
      link: r?.link ? String(r.link) : null,
      tag: computeTag(startDate, endDate, today),
    };
  };
}
