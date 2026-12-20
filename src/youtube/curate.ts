import { log } from "../util/log.ts";
import { getTabSettings, tabTimeoutMs } from "../settings/tab-settings.ts";
import { runAgentQueryText } from "../util/agent-query.ts";
import { hoistStrayFields, parseLlmJsonOrReask } from "../util/llm-json.ts";
import { modelJsonReasker } from "../util/llm-json-reask.ts";
import { getAgentModel } from "../util/model-store.ts";
import { localDate } from "../util/date.ts";
import { checkRecency, parseTimestamp, promptWindow, toLocalIso, windowEndingAt, type RecencyWindow } from "../util/recency.ts";
import { loadCategories } from "./categories.ts";
import { loadBlocklist, buildBlockMatcher, UNKNOWN_CHANNEL } from "./blocklist.ts";
import { isRecommendedChannel } from "../../shared/youtube.ts";
import { activeWatched, buildWatchedMatcher } from "./watched.ts";
import { buildDismissMatcher, dismissedHints } from "./dismissed.ts";
import { buildReclassSection } from "./reclass.ts";
import { enrichVideos, fetchWatchInfo, filterOutShorts } from "./oembed.ts";
import { harvestFreshUploads, type RssVideo } from "./channels.ts";
import { channelDiscoverySchema, youtubeOutputSchema } from "../util/llm-schemas.ts";
import type {
  YoutubeSnapshot,
  YoutubeVideo,
  YoutubeCategory,
  YoutubeCategoryDef,
  BlockedChannel,
  DismissedVideo,
} from "../../shared/types.ts";

function nowLabel(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${localDate(d)} ${hh}:${mm}`;
}

/** YouTube watch/shorts/youtu.be URL에서 11자 video id 추출. 못 찾으면 null. */
export function extractVideoId(url: string | null | undefined): string | null {
  if (!url) return null;
  const s = String(url);
  const patterns = [
    /[?&]v=([A-Za-z0-9_-]{11})/, // watch?v=ID
    /youtu\.be\/([A-Za-z0-9_-]{11})/, // youtu.be/ID
    /\/shorts\/([A-Za-z0-9_-]{11})/, // /shorts/ID
    /\/embed\/([A-Za-z0-9_-]{11})/, // /embed/ID
    /\/live\/([A-Za-z0-9_-]{11})/, // /live/ID
  ];
  for (const re of patterns) {
    const m = re.exec(s);
    if (m) return m[1];
  }
  return null;
}

function thumbFor(videoId: string | null): string | null {
  return videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null;
}

/** 카테고리 검색 범위 라벨. 미지정/그 외는 한국 전용. */
function scopeLabel(region: YoutubeCategoryDef["region"]): string {
  return region === "global" ? "해외(영어 포함) 가능" : "한국 채널·한국어 영상만";
}

/**
 * region="kr"(한국 전용) 카테고리인데 실제로는 해외 영상인지 판정.
 * 큐레이터가 제목(title)은 한국어로 번역하므로 title 로는 판별 불가 → 원제(originalTitle)를 본다.
 * 원제에 한글이 없고 라틴 문자가 있으면(=번역 전 원문이 영어 등) 해외 영상 후보.
 * 단, 그 경우에도 채널명에 한글이 있으면(영어 제목을 단 한국 유튜버) 한국 영상으로 보고 통과 —
 * 원제가 없으면(한국 영상이면 큐레이터가 원제를 비우거나 title과 같게 둠) 통과.
 */
export function isForeignForKr(
  v: { originalTitle?: string | null; channel?: string },
  region: YoutubeCategoryDef["region"]
): boolean {
  if (region === "global") return false;
  const orig = (v.originalTitle ?? "").trim();
  if (!orig) return false;
  if (/[가-힣]/.test(orig)) return false; // 원제에 한글 → 한국 영상
  if (!/[A-Za-z]/.test(orig)) return false; // 라틴도 없음(숫자/기호뿐) → 판정 보류(통과)
  if (/[가-힣]/.test(v.channel ?? "")) return false; // 채널명에 한글 → 한국 채널(오탐 방지)
  return true; // 원제·채널 모두 비한국어 → 해외 영상
}

/**
 * 스냅샷 읽기 시점 지역 필터. kr 카테고리에서 해외 영상을 제거한 사본 반환.
 * (이미 저장된 스냅샷도 재수집 없이 즉시 정리 — applyBlocklist 와 동일한 읽기 필터 패턴)
 */
export function applyRegionFilter(
  snapshot: YoutubeSnapshot | null,
  defs: YoutubeCategoryDef[]
): YoutubeSnapshot | null {
  if (!snapshot) return snapshot;
  const regionByKey = new Map(defs.map((d) => [d.key, d.region]));
  return {
    ...snapshot,
    categories: snapshot.categories.map((c) => ({
      ...c,
      // 사용자가 수동으로 옮긴 카드(movedByUser)는 지역필터를 건너뛰어 배치를 존중한다.
      items: c.items.filter((v) => v.movedByUser || !isForeignForKr(v, regionByKey.get(c.key))),
    })),
  };
}

/**
 * 교차 카테고리 중복 제거: 같은 videoId 가 둘 이상의 카테고리에 들어가 있으면
 * (LLM 이 "한 영상은 가장 잘 맞는 한 곳에만" 규칙을 어길 때 발생 — 섬네일·업로드일이 같고
 * 요약만 살짝 다른 카드 쌍의 원인) 카테고리 배열 순서상 **먼저 나온 카테고리**의 것만 남기고
 * 이후 카테고리의 같은 영상은 버린다. videoId 가 없는 항목은 판별 불가라 그대로 둔다.
 * 순수 함수(입력 불변) — 수집 시점 정리와 읽기 시점 필터(applyYoutubeDedup)가 함께 쓴다.
 */
export function dedupeCategoriesByVideoId(categories: YoutubeCategory[]): YoutubeCategory[] {
  const seen = new Set<string>();
  return categories.map((c) => ({
    ...c,
    items: c.items.filter((v) => {
      if (!v.videoId) return true;
      if (seen.has(v.videoId)) return false;
      seen.add(v.videoId);
      return true;
    }),
  }));
}

/**
 * 읽기 시점 필터: 이미 저장된 스냅샷의 교차 카테고리 중복을 재수집 없이 즉시 제거.
 * (applyBlocklist·applyRegionFilter 와 동일한 읽기 필터 패턴 — 차단/지역 제거 뒤 마지막에 적용해
 * 지역필터로 한쪽이 사라진 영상이 다른 카테고리에는 남도록 한다.)
 */
export function applyYoutubeDedup(snapshot: YoutubeSnapshot | null): YoutubeSnapshot | null {
  if (!snapshot) return snapshot;
  return { ...snapshot, categories: dedupeCategoriesByVideoId(snapshot.categories) };
}

/** 제목/채널/원제 중 하나라도 제외 키워드를 포함하면 true(대소문자 무시). */
export function matchesExclude(
  v: { title: string; channel: string; originalTitle?: string | null },
  keywords: string[] | undefined
): boolean {
  if (!keywords || !keywords.length) return false;
  const hay = `${v.title} ${v.channel} ${v.originalTitle ?? ""}`.toLowerCase();
  return keywords.some((k) => {
    const t = k.trim().toLowerCase();
    return t.length > 0 && hay.includes(t);
  });
}

/**
 * 프롬프트 주입 전에 각 카테고리 추천 채널에서 **차단 채널을 걸러낸다**.
 * ⭐ 등록 후 같은 채널을 차단해도 추천 목록에서 자동 제거되지 않아, 그대로 두면
 * '절대 조사 금지'(차단)와 '신규 업로드 우선 채택'(추천)이 같은 채널에 동시에 주입되고
 * 취향 학습·유사 채널 발굴이 차단 채널을 긍정 표본으로 삼는 모순이 생긴다.
 */
export function stripBlockedRecommended(
  defs: YoutubeCategoryDef[],
  blocked: BlockedChannel[]
): YoutubeCategoryDef[] {
  if (!blocked.length) return defs;
  return defs.map((d) => {
    const list = d.recommendedChannels;
    if (!list?.length) return d;
    // 이 카테고리에 적용되는 차단(전역 또는 이 카테고리)만 반영 — 다른 카테고리에서만 차단된 채널은 유지.
    const relevant = blocked.filter((b) => b.categoryKey == null || b.categoryKey === d.key);
    if (!relevant.length) return d;
    const kept = list.filter(
      (e) => !relevant.some((b) => isRecommendedChannel([e], b.channel, b.handle))
    );
    return kept.length === list.length ? d : { ...d, recommendedChannels: kept };
  });
}

export function buildPrompt(
  defs: YoutubeCategoryDef[],
  today: string,
  cutoff: string,
  /** 조사 기간(시간) — 실행 시점 기준 최근 N시간. */
  freshHours: number,
  now: string,
  blocked: string[],
  watchedTitles: string[] = [],
  reclassSection = "",
  seedByCat: Map<string, RssVideo[]> = new Map(),
  blockedByCat: Map<string, string[]> = new Map(),
  // 제외 영상은 **맨 뒤**에 붙인다 — watchedTitles 뒤에 끼워 넣으면 reclass.test.ts 처럼
  // reclassSection 을 위치 인자로 넘기는 기존 호출부가 조용히 어긋난다.
  dismissedItems: DismissedVideo[] = [],
  /** 정확한 조사 구간 문구(예: "2026-11-22 09:00 ~ 2026-11-23 09:00 (한국시간)"). 없으면 날짜로. */
  windowText = `${cutoff} ~ ${today}`
): string {
  const cats = defs
    .map((c) => {
      const exclude =
        c.excludeKeywords && c.excludeKeywords.length
          ? ` [제외(절대 넣지 마라): ${c.excludeKeywords.join(", ")}]`
          : "";
      const recommend =
        c.recommendedChannels && c.recommendedChannels.length
          ? ` [추천 채널(먼저 확인): ${c.recommendedChannels.join(", ")}]`
          : "";
      // 이 카테고리 전용 제외 채널 — 다른 카테고리에서는 이 채널을 계속 조사해도 된다.
      const catBlocked = blockedByCat.get(c.key) ?? [];
      const blockedHere = catBlocked.length
        ? ` [제외 채널(이 카테고리에서만 넣지 마라 — 다른 카테고리에서는 조사 가능): ${catBlocked.join(", ")}]`
        : "";
      return `${c.emoji} ${c.label} (key: "${c.key}") [검색범위: ${scopeLabel(c.region)}]${exclude}${recommend}${blockedHere}${
        c.description ? ` — ${c.description}` : ""
      }`;
    })
    .join("\n  - ");
  const blockSection = blocked.length
    ? `\n\n🚫 전역 제외 채널(사용자가 모든 카테고리에서 차단 — 절대 포함 금지, 검색·조사 대상에서 빼라):\n  - ${blocked.join(
        "\n  - "
      )}\n  이 채널들의 영상은 어떤 카테고리에도 넣지 마라.`
    : "";
  const watchedSection = watchedTitles.length
    ? `\n\n👁 이미 본 영상(사용자가 '본영상'으로 체크 — 다시 넣지 마라):\n  - ${watchedTitles.join(
        "\n  - "
      )}\n  위와 동일한 영상은 어떤 카테고리에도 넣지 마라(제목이 조금 달라도 같은 영상이면 제외).`
    : "";
  // 🙅 제외 영상: 사용자가 카드의 [제외] 버튼으로 걷어낸 영상.
  // 🚫 제외 채널과 **성격이 다르다** — 저쪽은 "이 채널이 싫다"(채널 배제), 이쪽은 "채널은 맞는데
  // 이런 종류의 영상은 아니다"(종류 회피)다. 둘을 섞어 지시하면 큐레이터가 채널을 통째로 버리게 되므로
  // 하드 규칙(그 영상 자체 금지)과 소프트 신호(비슷한 종류 후순위)를 프롬프트에서 명시적으로 분리한다.
  const dismissLines = dismissedItems
    .map((d) => {
      const title = d.title?.trim() || d.videoId; // 원클릭 제외라 제목이 비어 있을 수 있다
      const channel = d.channel?.trim() || UNKNOWN_CHANNEL;
      const where = d.categoryKey ? ` [${d.categoryKey} 카테고리에서 거부]` : "";
      const reason = d.reason?.trim() ? ` (사유: ${d.reason.trim()})` : "";
      return `"${title}" — ${channel}${where}${reason}`;
    })
    .join("\n  - ");
  const dismissedSection = dismissLines
    ? `\n\n🙅 제외한 영상(사용자가 카드에서 직접 걷어낸 영상 — **채널이 아니라 영상의 '종류'를 거부**한 것이다):\n  - ${dismissLines}\n  규칙(두 층위를 반드시 구분해서 지켜라):\n  - (1) **하드 규칙**: 위 목록의 영상 자체는 어떤 카테고리에도 다시 넣지 마라(제목이 조금 달라도 같은 영상이면 제외).\n  - (2) **학습 신호**: 이 목록은 "채널은 맞지만 **이런 종류**의 영상은 원하지 않는다"는 사용자 신호다.\n    목록의 공통점(주제 각도·형식·깊이·톤)을 파악해, **비슷한 성격의 다른 영상도 우선순위를 낮춰라**.\n  - 단 **채널 자체를 배제하지는 마라** — 여기 적힌 채널의 다른 영상은 종류만 다르면 계속 후보로 올려도 된다.\n    채널을 통째로 빼는 것은 🚫 제외 채널 섹션만의 역할이다(그 목록에 없는 채널을 임의로 배제하지 마라).\n  - **(사유: ...)가 붙은 항목은 사용자의 명시적 지시**로 취급해 반드시 준수하라. 그 사유에 해당하는 영상은\n    다른 채널의 영상이라도 똑같이 피한다.\n  - [카테고리에서 거부] 표기는 어느 맥락에서 거부됐는지를 알려준다 — 그 카테고리에서 특히 강하게 회피하되,\n    사유가 카테고리와 무관한 성격(형식·톤 등)이면 다른 카테고리에도 같은 취향을 적용하라.`
    : "";
  // ⭐ 취향 프로필: 사용자가 카드에서 직접 별표한 추천 채널이 하나라도 있으면,
  // '먼저 확인할 목록'을 넘어 취향 신호로 적극 활용하도록 별도 섹션을 주입한다.
  const hasRecommended = defs.some((c) => c.recommendedChannels?.length);
  const tasteSection = hasRecommended
    ? `

⭐ 취향 프로필(추천 채널 — 사용자가 영상 카드에서 직접 별표한 채널, 각 카테고리의 [추천 채널] 표기):
- 추천 채널은 사용자가 "이 채널 영상을 다음에도 보고 싶다"고 고른 **명시적 취향 신호**다. 최대한 활용하라.
- (1) 신규 업로드 최우선: 추천 채널 **각각의** 최근 업로드를 개별 확인하라. 확인은 **WebSearch가 확실하다**
  (예: "site:youtube.com <채널명 또는 @핸들>", "<채널명> 최신 영상 <핵심 키워드>").
  채널 페이지를 WebFetch로 열면 영상 목록이 **안 보일 수 있다**(스크립트 렌더링) — 빈 결과를 "새 영상 없음"으로
  단정하지 말고 반드시 검색으로 다시 확인하라. 신선도 창 안의 새 영상이 있으면 관련성이 맞는 한 **빠뜨리지 말고 우선 채택**한다.
- (2) 취향 학습(**카테고리별**): 각 카테고리에서는 **그 카테고리에 표기된** 추천 채널들의 공통점
  (다루는 주제·형식(튜토리얼/리뷰/해설)·깊이·톤)을 파악하고, 그 카테고리에서 추천 채널 밖 후보를 고를 때
  **그 취향과 닮은 영상을 우선**하라. 다른 카테고리의 추천 채널 취향을 끌어오지 마라.
- (3) 유사 채널 발굴: 추천 채널과 성격이 비슷한 다른 채널의 좋은 영상도 적극 후보에 올려,
  사용자가 취향에 맞는 새 채널을 발견하게 하라.
- 단, 취향 신호는 **어떤 절대 규칙도 이기지 못한다**: 신선도·다양성·검색범위·🚫제외 채널·👁본영상·🙅제외 영상 규칙이
  항상 우선한다(추천 채널이라도 오래된 영상 금지, 같은 채널 최대 2개 유지, 추천 채널만으로 카테고리를 채우지 마라.
  제외 채널이나 그와 비슷한 성향의 채널을 '유사 채널'로 발굴하지 마라.
  **추천 채널의 영상이라도 🙅제외한 영상과 같은 종류면 넣지 마라** — 별표는 채널 신호, 제외는 종류 신호라 서로 층위가 다르다).`
    : "";
  // 📌 확정 신선 후보: 추천/발굴 채널 RSS에서 게시일이 이미 검증된 창 안 영상.
  // WebSearch/WebFetch가 구조적으로 못 찾는 '채널 최신 업로드'를 서버가 대신 확보해 주입한다.
  const seedLines = defs
    .map((c) => {
      const vids = (seedByCat.get(c.key) ?? []).slice(0, 12);
      if (!vids.length) return "";
      const rows = vids
        .map((v) => `    · ${v.publishedAt ? v.publishedAt.slice(0, 16).replace("T", " ") : v.date} | ${v.channel} | videoId=${v.videoId} | ${v.title}`)
        .join("\n");
      return `  ▸ ${c.label} (key: "${c.key}"):\n${rows}`;
    })
    .filter(Boolean)
    .join("\n");
  const seedSection = seedLines
    ? `\n\n📌 확정 신선 후보(추천·발굴 채널 RSS — 게시 시각이 이미 조사 구간(${windowText}) 안으로 검증됨. videoId·게시 시각·채널을 그대로 신뢰하라):\n${seedLines}\n  규칙:\n  - 이 목록의 영상은 **실존·신선이 서버로 보증**됐다. 카테고리 주제에 맞으면 **반드시 채택**하라(WebFetch로 watch 내용을 열어 실제 내용을 한국어로 요약).\n  - date·publishedAt 은 위 게시 시각을 **그대로** 쓰고, url은 https://www.youtube.com/watch?v=<videoId> 형식으로 적는다.\n  - 더 알맞은 다른 카테고리가 있으면 거기에 넣어도 된다. 단 주제와 무관하거나 🚫제외 채널·👁본영상 규칙에 걸리면 넣지 않는다.\n  - 이 목록이 전부는 아니다 — 창 안의 다른 좋은 영상도 WebSearch로 추가로 찾아 섞어라.`
    : "";
  return `너는 한국어 유튜브 소식 큐레이터다. 지금 시각은 ${now}. **실행 시점 기준 최근 ${freshHours}시간 이내(${windowText})**에
업로드된 YouTube 영상만 모아 아래 ${defs.length}개 카테고리로 정리한다. 이 신선도 기준은 **모든 카테고리에 예외 없이 동일하게** 적용된다.
모든 제목·요약은 **반드시 한국어**로 작성한다(영어 영상도 한국어로 번역·요약). 원제는 originalTitle에 보존한다.

카테고리:
  - ${cats}${blockSection}${watchedSection}${dismissedSection}${tasteSection}${seedSection}${reclassSection}

🌐 검색 범위(각 카테고리의 [검색범위]를 반드시 준수):
- "한국 채널·한국어 영상만": **한국 유튜버가 만든 한국어(음성/자막) 영상만** 채택한다.
  - 해외 유튜버(예: MKBHD, Dave2D, Linus Tech Tips, JerryRigEverything 등) 영상은 **절대 넣지 마라**.
  - 원본이 영어 등 외국어인 영상은, 제목을 한국어로 번역할 수 있더라도 이 카테고리에 **넣지 마라**.
  - 즉 "번역해서 넣기"는 금지 — 한국인이 한국어로 말하는 영상만.
  - 검색도 한국어 키워드 위주로 하고, 한국 채널을 우선 확인한다. 애매하면 제외한다.
- "해외(영어 포함) 가능": 국가 제한 없이 좋은 영상을 채택하되(요약은 한국어).

조사 방법(WebSearch / WebFetch 사용 — 전문적으로 충분히 조사):
1. 각 카테고리마다 WebSearch를 **서로 다른 각도로 최소 4회 이상** 수행한다. YouTube 영상을 노린 쿼리를 쓴다:
   - 주제 키워드: "site:youtube.com <주제> <이번주/최신>", "<주제> 강의/튜토리얼/활용법 youtube".
   - 도구·제품명: "<도구명> tutorial youtube", "<제품명> review youtube".
   - 채널 확인: 각 카테고리의 **[추천 채널(먼저 확인)]** 에 적힌 채널과 description에 언급된 채널들의 **최근 업로드**를 우선 확인한다. 채널명/@핸들 + 핵심 키워드의 WebSearch가 확실하다("site:youtube.com <채널명 또는 @핸들>" 등). 채널 페이지 WebFetch는 영상 목록이 안 보일 수 있으니 빈 결과면 검색으로 재확인한다. 단, 추천 채널이라도 신선도·관련성 기준은 동일하게 적용한다(오래된 영상은 제외).
   - description에 여러 갈래(번호 목록)가 있으면 **갈래마다 별도로 검색**한다. 한 갈래·한 도구가 결과를 독식하면 안 된다.
   - description이 짧은 카테고리도 주제의 인접 영역(신제품 소식·비교·활용법·업계 이슈 등)까지 폭넓게 검색한다.
2. 후보 영상은 WebFetch로 watch 페이지나 검색결과를 열어 **업로드 날짜·채널명·조회수·핵심 내용**을 확인한다.
   - watch URL은 반드시 정식 형식(https://www.youtube.com/watch?v=...)으로 적는다.
3. 요약(summary)은 제목을 바꿔 쓴 게 아니라 **영상이 실제로 무엇을 다루는지**(주요 포인트 2~4개)를 한국어로 적는다.

⚠️ 신선도 규칙(실행 시점 기준 최근 ${freshHours}시간 — 시각 단위, 최우선):
- 목표: 업로드 **시각**이 **${windowText}** 안인 최근 영상을 카테고리마다 **빠짐없이** 찾아낸다. 날짜가 아니라 시각으로 판정한다
  (예: 구간 시작이 어제 09:00 이면 어제 08:00 업로드는 밖이다).
- **시각의 최종 판정은 서버가 한다**: 네가 넣은 각 영상은 서버가 **실제 업로드 시각을 유튜브 watch 페이지에서 직접 재검증**해, 구간 밖이면 자동으로 드롭하고 존재하지 않는(지어낸) 영상도 제거한다.
  watch 페이지에서 시각을 못 구하면 날짜만으로 보수적으로 판정한다(그 날 전체가 구간 안인 날짜만 통과).
  → 그러니 **정확한 일자를 확신 못 한다는 이유로 최근으로 보이는 영상을 버리지 마라.** 후보로 올리기만 하면 서버가 진짜 날짜로 걸러준다. **0건을 내는 것보다, 최근으로 보이는 후보를 폭넓게 올리는 편이 항상 옳다**(오래된 건 서버가 알아서 떨궈낸다).
- 각 영상 date에는 **파악한 최선의 업로드일**을 "YYYY-MM-DD"로, publishedAt에는 업로드 **시각**을 알면 "YYYY-MM-DDTHH:mm+09:00"(한국시간)으로 적는다(모르면 null). 근거 없이 경계 시각으로 **위조하지는 마라**(어차피 서버가 실제 시각으로 교체·검증한다).
- 단 **명백히 오래된 영상(몇 주·몇 달 전)은 애초에 넣지 마라** — 재검증이 실패(마크업/네트워크)하면 걸러지지 않을 수 있으니, "최근에 올라온 것 같다"는 근거가 있는 영상만 후보로 올린다.
- **최신 우선**: 가장 최근 영상을 앞세우고, 구간 시작 근처에만 몰리지 마라.
- 특히 **추천 채널의 최근 업로드는 우선 확인해, 신선도 창 안으로 보이면 반드시 후보에 올린다**(관련성이 맞는 한 빠뜨리지 마라).

🎯 다양성 규칙(신선도 다음으로 중요):
- 한 카테고리 안에서 같은 도구·제품·주제로 편중 금지 — 서로 다른 주제·도구·채널을 고르게 섞어라.
- 같은 채널의 영상은 카테고리당 최대 2개.
- 카테고리 주제와 무관한 영상으로 개수를 채우지 마라(관련성이 애매하면 제외).

품질 규칙:
- **YouTube Shorts(세로형 짧은 영상)는 제외** — 일반 가로형 영상만 채택한다(서버도 Shorts 를 확인해 자동 제거하지만, 애초에 넣지 마라). **라이브(방송 중·예정)도 제외** — 아직 방송 전이거나 지금 생방송 중인 영상은 넣지 마라(서버도 watch 페이지로 확인해 자동 제거한다. 단 이미 끝난 라이브 다시보기는 일반 영상으로 취급). 중복 재업로드도 제외, 같은 영상은 한 번만.
- 카테고리당 **6개 이상을 목표로, 최대 12개**까지 채택(단 신선도·관련성 규칙이 항상 우선 — 좋은 영상이 부족하면 적어도 된다).
- 조회수가 높거나 신뢰도 높은 채널을 우선하되, 다양성 규칙을 지킨다.
- 한 영상이 여러 카테고리에 맞으면 가장 잘 맞는 **한 곳**에만 넣는다.

출력 형식 — 검증을 마친 뒤 **아래 JSON 한 개만** 출력(다른 텍스트 없이). 각 카테고리 key 아래 영상 배열, 없으면 빈 배열:
{"categories":{${defs
    .map(
      (c) =>
        `"${c.key}":[{"title":string,"originalTitle":string|null,"channel":string,"channelHandle":string|null,"date":"YYYY-MM-DD","publishedAt":"YYYY-MM-DDTHH:mm+09:00"|null,"summary":string,"url":string,"views":string|null,"duration":string|null}]`
    )
    .join(",")}},
"notes":string|null}`;
}


function normDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  return m ? v.trim() : null;
}

/** 날짜가 cutoff~today 안이면 통과 — LLM 후보의 느슨한 1차 거름(최종 판정은 verifyRealDates 의 시각 단위). */
function isFresh(date: string | null, today: string, cutoff: string): boolean {
  return !!date && date >= cutoff && date <= today;
}

/**
 * 실제 업로드 **시각** 재검증 + 라이브(방송중/예정) 제외. watch 페이지를 한 번 받아 둘 다 처리한다.
 * - 라이브: 방송 중이거나 아직 시작 전(예정)인 라이브는 취합에서 제외(종료된 라이브 다시보기 VOD 는 유지).
 * - 시각: LLM 이 준 date·publishedAt 은 검증 불가라 필터 통과를 위해 경계로 위조되기 쉽다(실측: 07-06 표기 영상 다수가
 *   실제 06-26~07-04). watch 페이지의 실제 업로드 시각으로 교체하고 조사 구간(실행 시점 기준 최근 N시간) 밖이면 드롭한다.
 * - watch 페이지가 날짜만 주거나 못 받으면(마크업 변경·네트워크): RSS 처럼 서버가 받은 시각(trusted)은 그대로 쓰고,
 *   LLM 이 준 값은 **시각을 믿지 않고 날짜만으로 보수적으로**(그 날 전체가 구간 안일 때만) 판정해 timeApprox 로 표시한다.
 */
async function verifyRealDates(
  items: YoutubeVideo[],
  window: RecencyWindow,
  /** 서버가 RSS 로 받은 게시 시각(믿을 수 있는 값) — videoId → 시각·날짜. */
  trusted: Map<string, { publishedAt: string | null; date: string }> = new Map(),
  concurrency = 6
): Promise<YoutubeVideo[]> {
  // watch 페이지(≈1MB)를 후보 수만큼 받으므로 동시 요청을 제한한다 — 무제한 팬아웃은 429/타임아웃을
  // 유발하고, 그 실패는 라이브·신선도 판정을 조용히 약하게 만든다(집 IP 429 취약).
  const out: YoutubeVideo[] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const checked = await Promise.all(
      batch.map(async (v): Promise<YoutubeVideo | null> => {
        const info = v.videoId ? await fetchWatchInfo(v.videoId) : { date: null, publishedAt: null, live: false };
        if (info.live) {
          log.info(`유튜브 라이브(방송중/예정) 제외 — ${v.videoId} "${v.title}"`);
          return null;
        }
        const rss = v.videoId ? trusted.get(v.videoId) : undefined;
        const basis = info.publishedAt
          ? { publishedAt: info.publishedAt, date: info.date }
          : rss?.publishedAt
            ? rss
            : info.date
              ? { publishedAt: null, date: info.date }
              : { publishedAt: null, date: v.date }; // LLM 시각은 믿지 않는다
        const c = checkRecency(basis, window);
        if (!c.ok) {
          log.info(
            `유튜브 신선도 재검증 드롭 — ${v.videoId} 실제 ${basis.publishedAt ?? `${basis.date}(날짜만)`} (구간 밖: ${c.reason}, LLM표기 ${v.publishedAt ?? v.date})`
          );
          return null;
        }
        return { ...v, date: basis.date ?? v.date, publishedAt: basis.publishedAt, timeApprox: c.approx };
      })
    );
    for (const v of checked) if (v != null) out.push(v);
  }
  return out;
}

function nonEmpty(v: unknown, max: number): string | null {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s.slice(0, max) : null;
}

function normVideo(r: any): YoutubeVideo | null {
  const title = String(r?.title ?? "").trim();
  const date = normDate(r?.date);
  const url = String(r?.url ?? "").trim();
  const videoId = extractVideoId(url);
  const at = parseTimestamp(r?.publishedAt);
  const day = date ?? (at ? localDate(at) : null);
  // 제목·날짜·식별 가능한 유튜브 URL이 없으면 버림(신선도/링크 판정 불가).
  if (!title || !day || !videoId) return null;
  return {
    title: title.slice(0, 200),
    originalTitle: nonEmpty(r?.originalTitle, 200),
    channel: String(r?.channel ?? "").slice(0, 80) || UNKNOWN_CHANNEL,
    channelHandle: nonEmpty(r?.channelHandle, 60),
    date: day,
    publishedAt: at ? toLocalIso(at) : null,
    summary: String(r?.summary ?? "").slice(0, 1000),
    url: `https://www.youtube.com/watch?v=${videoId}`,
    videoId,
    thumbnail: thumbFor(videoId),
    views: nonEmpty(r?.views, 40),
    duration: nonEmpty(r?.duration, 16),
  };
}

function toCategory(def: YoutubeCategoryDef, items: YoutubeVideo[]): YoutubeCategory {
  return { key: def.key, label: def.label, emoji: def.emoji, color: def.color, items };
}

function emptySnapshot(date: string, note: string): YoutubeSnapshot {
  return {
    date,
    updatedAt: new Date().toISOString(),
    source: "empty",
    freshHours: getTabSettings().youtube.freshHours,
    categories: loadCategories().map((c) => toCategory(c, [])),
    notes: note,
  };
}

/** RSS 영상 → YoutubeVideo. LLM이 시딩된 영상을 빠뜨렸을 때의 폴백 병합용(요약은 RSS 설명 앞부분). */
function rssToVideo(r: RssVideo): YoutubeVideo {
  const summary = r.description?.trim() ? r.description.trim().slice(0, 300) : "채널 최신 업로드.";
  return {
    title: r.title,
    originalTitle: null,
    channel: r.channel,
    channelHandle: null,
    date: r.date,
    publishedAt: r.publishedAt ?? null,
    summary,
    url: `https://www.youtube.com/watch?v=${r.videoId}`,
    videoId: r.videoId,
    thumbnail: thumbFor(r.videoId),
    views: null,
    duration: null,
  };
}

/**
 * 채널 발굴 1회 예산(ms). **탭 예산(운영 설정 timeouts.youtubeMin)과 별개인 곁가지 예산**이라
 * config 로 올리지 않고 여기 둔다 — 실패해도 fail-open(추천 채널만으로 진행)이고, 조정 근거가
 * 곧 이 주석이라 값과 근거를 떼어 놓을 이유가 없다(agent-query.ts 의 FALLBACK_TIMEOUT_MS 와 같은 결).
 *
 * 도구 없는 1턴이라 원래는 수십 초짜리지만, 카테고리 수만큼 채널을 나열하는 출력이 길고
 * (실측 5천 토큰대) 추론 모델은 그 앞에 생각 시간을 더 쓴다 — 120s 로는 실제로 초과했다.
 * 여기서 실패하면 발굴 채널이 통째로 빠져 RSS 후보가 급감하므로(실측 54건→9건) 여유를 준다.
 *
 * 실측(완료 로그 n=23): 중앙 40초 · p90 61초 · 최대 133초 — 240초는 최대치의 1.8배다.
 * 2026-08-02 00:15Z 에 한 번 초과했지만 그날은 절전 사고일이고 그 실행의 벽시계는 483초였다.
 * 예산이 유효 시간(deadline.ts) 기준으로 바뀐 지금 240초를 더 늘릴 근거는 실측에 없다.
 */
export const CHANNEL_DISCOVERY_TIMEOUT_MS = 240_000;

/**
 * Gemini(agy) 경로의 채널 발굴 예산(ms). Gemini 4 Neon XHigh 는 추론 시간이 길어 도구 없는 1턴에서도
 * 240초를 넘겼다(2026-11-22 실측, 보고서 미리보기 20261122T122053Z-7deb — 발굴 실패로 추천 채널만 사용).
 * 탭 예산(기본 20분) 안에서 발굴만 8분까지 허용한다. 다른 모델 경로는 위 240초 그대로다.
 * Gemini Helium(high)은 53초에 끝났지만(2026-12-20, 1회) 상한일 뿐이라 줄이지 않는다.
 */
export const GEMINI_CHANNEL_DISCOVERY_TIMEOUT_MS = 480_000;

/** 모델별 채널 발굴 예산. gemini-* 만 길게 준다. */
export function channelDiscoveryTimeoutMs(model: string): number {
  return /^gemini-/i.test(model) ? GEMINI_CHANNEL_DISCOVERY_TIMEOUT_MS : CHANNEL_DISCOVERY_TIMEOUT_MS;
}

/**
 * 카테고리별 '조사할 채널' 발굴. LLM 지식으로 실존 채널명을 나열하고(웹 도구 없이 1턴 — 빠름),
 * 서버가 그 이름을 channelId→RSS 로 실검증한다(채널명은 LLM, 최신 영상·게시일은 RSS 진실).
 * 실패하면 빈 맵(추천 채널만으로 진행).
 */
async function discoverChannels(
  defs: YoutubeCategoryDef[],
  model: string = getAgentModel(),
  strictModel = false
): Promise<Record<string, string[]>> {
  if (!defs.length) return {};
  const catList = defs
    .map(
      (c) =>
        `- key="${c.key}" ${c.label} [${c.region === "global" ? "해외 포함" : "한국"}]${
          c.description ? ` — ${c.description.slice(0, 120)}` : ""
        }`
    )
    .join("\n");
  const prompt = `아래 각 유튜브 카테고리 주제를 **정기적으로 업로드하는 실존 유튜브 채널**을 카테고리마다 8~12개씩 나열하라(한국 카테고리는 한국 채널 위주, "해외 포함"이면 해외 채널도 가능). 반드시 실제 존재하는 채널만(불확실하면 넣지 마라).
표기 규칙: **채널명(한글/영문)으로 적어라.** @핸들은 실제 ASCII 핸들(예: @ITSub)을 확실히 아는 경우에만 병기하고, 한글 이름에 @를 임의로 붙이지 마라(@고몽여행 같은 가짜 핸들 금지).
카테고리:
${catList}

출력은 JSON 하나만(다른 텍스트 없이):
{"channels":{${defs.map((c) => `"${c.key}":["채널명 또는 @핸들"]`).join(",")}}}`;
  const label = strictModel ? `유튜브 채널 발굴(${model})` : "유튜브 채널 발굴";
  try {
    const text = await runAgentQueryText(
      prompt,
      {
        tools: [], // 웹 도구 없이 지식 기반 1턴 — 빠르고 저렴
        permissionMode: "bypassPermissions",
        settingSources: [],
        maxTurns: 1,
        model,
        systemPrompt:
          "너는 유튜브 채널 생태계에 정통한 전문가다. 실존하는 채널만 정확히 나열하고 지정된 JSON 하나만 출력한다.",
      },
      channelDiscoveryTimeoutMs(model), // 근거는 상수 선언부 주석
      label,
      { strictModel, jsonSchema: channelDiscoverySchema(defs.map((d) => d.key)) }
    );
    // 발굴은 실패해도 추천 채널만으로 진행하므로 재요청 없이 관대한 파싱만 한다.
    const parsed = (await parseLlmJsonOrReask(text, { label })).value as any;
    const ch = parsed?.channels ?? {};
    const out: Record<string, string[]> = {};
    for (const meta of defs) {
      const arr = Array.isArray(ch[meta.key]) ? ch[meta.key] : [];
      out[meta.key] = arr
        .filter((s: unknown): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s: string) => s.trim())
        .slice(0, 15);
    }
    return out;
  } catch (e) {
    log.warn(`유튜브 채널 발굴 실패(추천 채널만 사용): ${(e as Error).message}`);
    return {};
  }
}

/**
 * AI·LLM / 신제품 리뷰 등 유튜브 영상을 Claude Agent SDK(WebSearch/WebFetch)로 전문 조사·요약한다.
 * 최근 youtubeFreshDays 이내 영상만 채택. 실패 시 빈 스냅샷 반환.
 *
 * 추천/발굴 채널의 최근 업로드는 서버가 RSS 로 직접 확보(harvestFreshUploads)해 큐레이션에 시딩하고,
 * LLM 이 빠뜨린 것은 후단에서 폴백 병합한다 — 검색이 못 찾는 '채널 최신 업로드'를 확실히 노출하기 위함.
 */
export interface CurateYoutubeOptions {
  /** 실행 모델. 미지정이면 대시보드에서 고른 모델(getAgentModel). */
  model?: string;
  /** true 면 지정 모델만 쓰고(대체 금지) 실패를 빈 스냅샷으로 삼키지 않고 던진다. */
  strict?: boolean;
  /**
   * 호출부가 미리 받은 **추천 채널** RSS 신선 업로드(카테고리 key → 영상). 주면 추천 채널은 다시
   * 받지 않고 이것을 시드로 쓴다 — 일일 보고서가 세 모델에 같은 공용 원자료를 주려고 쓴다.
   * 모델별 채널 발굴분은 각 모델의 독립 조사라 여기서 받지 않고 실행마다 따로 받는다.
   */
  sharedSeeds?: Map<string, RssVideo[]>;
  /**
   * false 면 LLM 이 고르지 않은 시드를 결과에 덧붙이지 않는다(기본 true — 대시보드는 '창 안 영상은
   * 무조건 노출'). 보고서는 '그 모델이 실제로 고른 항목'만 모델 결과로 집계해야 해서 끈다.
   */
  seedFallback?: boolean;
  /**
   * 조사 구간(실행 시점 기준 최근 N시간). 보고서는 세 모델이 같은 구간을 쓰도록 실행 시작 때 한 번 정해 넘긴다.
   * 없으면 지금 시각과 운영 설정 youtube.freshHours 로 만든다.
   */
  window?: RecencyWindow;
}

export async function curateYoutube(date: string, opts: CurateYoutubeOptions = {}): Promise<YoutubeSnapshot> {
  const model = opts.model ?? getAgentModel();
  const strict = opts.strict === true;
  const curateLabel = opts.model ? `유튜브 큐레이션(${opts.model})` : "유튜브 큐레이션";
  // 실행 시작 시점에 한 번 정한다(대시보드 저장 즉시 다음 수집부터 반영 + 한 실행 안에서는 일관).
  const window = opts.window ?? windowEndingAt(new Date(), getTabSettings().youtube.freshHours);
  const freshHours = window.hours;
  // 날짜 표기용(프롬프트 보조·LLM 후보의 느슨한 1차 거름). 최종 판정은 시각 단위(checkRecency).
  const cutoff = localDate(window.start);
  const today = date >= localDate(window.end) ? date : localDate(window.end);
  const defs = loadCategories();
  const blockList = loadBlocklist();
  const blockLabel = (b: BlockedChannel) => (b.handle ? `${b.channel} (${b.handle})` : b.channel);
  // 전역 차단(categoryKey=null)은 프롬프트 상단 '🚫 전역 제외 채널' 섹션으로.
  const globalBlockedLabels = blockList.filter((b) => b.categoryKey == null).map(blockLabel);
  // 카테고리별 차단은 그 카테고리 라인에만 붙인다(다른 카테고리에서는 계속 조사 가능).
  const blockedByCat = new Map<string, string[]>();
  for (const b of blockList) {
    if (b.categoryKey == null) continue;
    const arr = blockedByCat.get(b.categoryKey) ?? [];
    arr.push(blockLabel(b));
    blockedByCat.set(b.categoryKey, arr);
  }
  const isBlocked = buildBlockMatcher();
  // '본영상'으로 체크된 영상은 수집에서 제외한다: 프롬프트로 미리 알리고(중복 조사 방지),
  // 최종적으로 videoId 기준 하드 후필터로 확실히 제거한다.
  const isWatched = buildWatchedMatcher();
  // 사용자가 제외한 영상도 같은 방식으로 이중 방어한다: 프롬프트로 알리고(+종류 회피 학습),
  // videoId 기준 하드 후필터로 확실히 제거한다. 본영상과 달리 만료가 없어 영구히 걸린다.
  const isDismissed = buildDismissMatcher();
  const dismissHints = dismissedHints();
  const watchedTitles = activeWatched()
    .map((w) => w.title)
    .filter((t): t is string => !!t)
    .slice(0, 40);
  // 차단 채널이 추천 목록에 남아 있으면 모순된 지시가 함께 주입되므로 프롬프트용 defs에서 제거
  // (카테고리별 차단은 해당 카테고리 추천에서만 제거 — stripBlockedRecommended 가 categoryKey 를 본다).
  const promptDefs = stripBlockedRecommended(defs, blockList);
  try {
    // ── RSS 하베스트: 추천 채널 + 발굴 채널의 창 안 업로드를 '확정 신선 후보'로 서버가 직접 확보 ──
    // (검색/페이지 파싱이 못 찾는 '채널 최신 업로드'를 RSS 로 확보 → 프롬프트 시딩 + 폴백 병합)
    const discovered = await discoverChannels(promptDefs, model, strict);
    const seedByCat = new Map<string, RssVideo[]>();
    for (const meta of promptDefs) {
      const shared = opts.sharedSeeds?.get(meta.key);
      const queries = shared
        ? [...(discovered[meta.key] ?? [])]
        : [...(meta.recommendedChannels ?? []), ...(discovered[meta.key] ?? [])];
      const harvested = queries.length ? await harvestFreshUploads(queries, window) : [];
      const fresh = shared
        ? [...shared, ...harvested.filter((v) => !shared.some((x) => x.videoId === v.videoId))]
        : harvested;
      // 차단 채널/본영상/제외 영상은 시드 단계에서 미리 제외(모순된 시딩 방지). 나머지 필터는 후단 파이프라인에서.
      // 차단은 이 카테고리(meta.key)에 적용되는 것만(전역 + 이 카테고리) — 다른 카테고리 차단은 여기서 무시.
      // 제외 영상을 시드로 다시 주입하면 "반드시 채택하라"(시드)와 "다시 넣지 마라"(제외)가 충돌해
      // 프롬프트가 자기모순에 빠지므로 여기서 반드시 걸러야 한다.
      seedByCat.set(
        meta.key,
        fresh.filter(
          (v) => !isBlocked(v.channel, null, meta.key) && !isWatched(v.videoId) && !isDismissed(v.videoId)
        )
      );
    }
    const seedTotal = [...seedByCat.values()].reduce((a, v) => a + v.length, 0);
    log.info(`유튜브 RSS 하베스트 — 확정 신선 후보 ${seedTotal}건(추천+발굴 채널)`);

    // 출력 형식 강제(Gemini 경로만 적용 — src/util/llm-schemas.ts). 프롬프트의 '출력 형식'과 같은 모양이다.
    const jsonSchema = youtubeOutputSchema(promptDefs.map((d) => d.key));
    const finalText = await runAgentQueryText(
      buildPrompt(promptDefs, today, cutoff, freshHours, nowLabel(), globalBlockedLabels, watchedTitles, buildReclassSection(defs), seedByCat, blockedByCat, dismissHints, promptWindow(window)),
      {
        // tools = 가용 도구 제한(웹 조사 외 Bash/Write 등 차단 — 외부 페이지 프롬프트 인젝션 방어),
        // allowedTools = 그 도구들을 무프롬프트 허용.
        tools: ["WebSearch", "WebFetch"],
        allowedTools: ["WebSearch", "WebFetch"],
        permissionMode: "bypassPermissions",
        settingSources: [],
        model, // 대시보드에서 고른 수집·큐레이션 공통 모델(보고서는 모델별 지정)
        // 카테고리당 갈래별 검색(최소 4회+)을 보장하되 과도한 탐색(=느린 수집)을 막기 위해 상한을 둔다.
        maxTurns: 120,
        systemPrompt:
          "너는 꼼꼼한 한국어 유튜브 소식 큐레이터다. AI·LLM과 신제품 리뷰 등 최신 YouTube 영상을 " +
          `실행 시점 기준 최근 ${freshHours}시간(${promptWindow(window)}) 안에 업로드된 영상만 채택하되(정확한 업로드 시각은 서버가 watch 페이지로 재검증하므로, 최근으로 보이는 후보를 '시각 확신 부족'을 이유로 0건으로 버리지 마라), 영어 영상도 한국어로 번역·요약하며, ` +
          "watch URL을 정확히 적고, 같은 영상은 통합해 마지막에 지정된 JSON 한 개만 출력한다.",
      },
      // 유튜브 전용 예산(기본 20분). 예전엔 공용 `agentQueryTimeoutMs`(60분)를 썼다.
      //
      // 실측(완료 로그 n=23): 중앙 192초 · p90 218초 · 최대 1993초. 최대값은 '오래 걸린 정상
      // 실행'이 아니라 maxTurns(120) 를 전부 소진하고 결과 47자만 남긴 폭주 런이다
      // (2026-07-26 05:18Z, 도구 86회). 그런 런은 더 기다려도 건질 게 없으므로 20분에서 끊고
      // catch-up 에 넘기는 편이 낫다. 앞단의 채널 발굴·RSS 하베스트까지 합쳐도 20분이면 넉넉하다.
      tabTimeoutMs("youtubeMin"),
      curateLabel,
      { strictModel: strict, jsonSchema }
    );
    if (!finalText) {
      if (strict) throw new Error("유튜브 큐레이션 결과가 비어 있습니다.");
      return emptySnapshot(today, "유튜브 큐레이션 결과가 비어 있습니다.");
    }

    // 세 모델 공통 관대 파서(src/util/llm-json.ts) — 뉴스와 같은 보강(복구 → 같은 모델 JSON 재출력 1회).
    const parsed = await parseLlmJsonOrReask(finalText, {
      label: curateLabel,
      reask: modelJsonReasker(model, curateLabel, strict, jsonSchema),
      shapeHint: '{"categories":{"<카테고리 key>":[영상…]},"notes":string|null}',
    });
    const p = parsed.value as any;
    hoistStrayFields(p, "categories", ["notes"]);
    const catsIn = p?.categories ?? {};

    // LLM이 전 카테고리에서 이미 넣은 videoId — 시드 폴백을 어느 카테고리에 병합할지 결정할 때
    // 교차 중복(같은 영상이 두 카테고리에)을 막는다.
    const llmUsedIds = new Set<string>();
    for (const key of Object.keys(catsIn)) {
      const arr = Array.isArray(catsIn[key]) ? catsIn[key] : [];
      for (const r of arr) {
        const v = normVideo(r);
        if (v?.videoId) llmUsedIds.add(v.videoId);
      }
    }

    const categories: YoutubeCategory[] = await Promise.all(
      defs.map(async (meta) => {
        const raw = Array.isArray(catsIn?.[meta.key]) ? catsIn[meta.key] : [];
        const seen = new Set<string>();
        const llmRaw: YoutubeVideo[] = raw
          .map(normVideo)
          .filter((x: YoutubeVideo | null): x is YoutubeVideo => !!x)
          .filter((x: YoutubeVideo) => isFresh(x.date, today, cutoff))
          .filter((x: YoutubeVideo) => {
            // 카테고리 내 videoId 중복 제거
            if (x.videoId && seen.has(x.videoId)) return false;
            if (x.videoId) seen.add(x.videoId);
            return true;
          });
        // LLM 이 찾아온 후보에서 Shorts 제거(시드는 하베스트에서 이미 걸러짐).
        const llmCandidates = await filterOutShorts(llmRaw);
        // 확정 신선 후보(RSS) 중 LLM이 빠뜨린 것을 폴백 병합 → '창 안 영상은 무조건 노출'.
        // 한 채널이 카테고리를 도배하지 않도록 채널당 3개로 제한.
        const perChannel = new Map<string, number>();
        const seedVids: YoutubeVideo[] = (opts.seedFallback === false ? [] : seedByCat.get(meta.key) ?? [])
          .filter((v) => !llmUsedIds.has(v.videoId) && !seen.has(v.videoId))
          .filter((v) => {
            const n = perChannel.get(v.channel) ?? 0;
            if (n >= 3) return false;
            perChannel.set(v.channel, n + 1);
            seen.add(v.videoId);
            return true;
          })
          .map(rssToVideo);
        const candidates: YoutubeVideo[] = [...llmCandidates, ...seedVids].slice(0, 20);

        // oEmbed로 실제 채널명/핸들 보강 + 존재하지 않는(지어낸) 영상 제거
        const enriched = await enrichVideos(candidates);

        // 차단 채널 제외(실제 채널명 기준, 이 카테고리에 적용되는 차단만) + 카테고리 제외 키워드(제목/채널)
        // 하드 필터 + 한국 전용(kr) 카테고리는 해외(원제가 비한국어) 영상 하드 제외.
        const items = enriched
          .filter((x) => !isBlocked(x.channel, x.channelHandle, meta.key))
          .filter((x) => !isWatched(x.videoId)) // '본영상' 체크된 영상은 수집 제외
          .filter((x) => !isDismissed(x.videoId)) // 사용자가 [제외]한 영상은 영구 수집 제외
          .filter((x) => !matchesExclude(x, meta.excludeKeywords))
          .filter((x) => !isForeignForKr(x, meta.region));

        // 마지막 관문: watch 페이지의 실제 업로드일로 신선도 재검증(LLM 의 날짜 위조 차단).
        // RSS 시드(공용·발굴)는 서버가 받은 게시 시각이라 믿을 수 있다(LLM 이 준 시각은 watch 재검증 없이는 믿지 않는다).
        const trusted = new Map(
          (seedByCat.get(meta.key) ?? []).map((r) => [r.videoId, { publishedAt: r.publishedAt ?? null, date: r.date }] as const)
        );
        const fresh = await verifyRealDates(items, window, trusted);
        // 최신(업로드일 내림차순) 우선 정렬 — 저장·API·보고서 모두 일관되게 최신순.
        fresh.sort((a, b) => b.date.localeCompare(a.date));
        return toCategory(meta, fresh);
      })
    );

    // 교차 카테고리 중복 제거: 카테고리별 파이프라인은 각자 videoId 를 dedup 하지만
    // 서로 다른 카테고리에 같은 영상이 걸치는 경우(LLM 이 한 영상을 두 곳에 배치)는 못 막는다.
    // 저장·API·보고서는 모두 이 스냅샷을 그대로 쓰므로 여기서 한 번 정리한다.
    const dedupedCategories = dedupeCategoriesByVideoId(categories);
    const total = dedupedCategories.reduce((a, c) => a + c.items.length, 0);
    const snapshot: YoutubeSnapshot = {
      date: today,
      updatedAt: new Date().toISOString(),
      source: "llm",
      freshHours,
      categories: dedupedCategories,
      notes: p?.notes ? String(p.notes) : null,
    };
    log.info(
      `유튜브 큐레이션(LLM) 완료 — 총 ${total}건 [` +
        dedupedCategories.map((c) => `${c.emoji}${c.items.length}`).join(" ") +
        "]"
    );
    return snapshot;
  } catch (e) {
    log.warn(`유튜브 큐레이션 실패: ${(e as Error).message}`);
    if (strict) throw e;
    return emptySnapshot(today, `유튜브 큐레이션 실패: ${(e as Error).message}`);
  }
}
