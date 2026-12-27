/**
 * Gemini(agy) 검색 결과 본문의 **문장 ↔ 출처** 짝. 모델이 기사 링크를 비워 보냈을 때 그 기사를 읽은 검색 결과에서 주소를 되찾는 데 쓴다
 * (src/news/recover-links.ts).
 *
 * search_web 결과는 본문 문장 뒤에 `[1][3]` 을 붙이고 끝에 `[1] [prnewswire.com](https://vertexaisearch…/grounding-api-redirect/…)` 로
 * 출처를 적는다. 이 본문은 stream-json 에 오지 않고 대화 기록 transcript_full.jsonl 에만 남는다(src/util/antigravity-query.ts 가 읽어 넣는다).
 * 실행 프로세스 안에서만 쓰는 메모리 저장소이고, 같은 때에 도는 다른 호출과 섞이지 않게 호출 이름표(label)로 나눈다.
 */
export interface SearchCitation {
  /** 출처 표시가 붙은 문장과 그 줄의 앞머리(제목 굵은 글씨). */
  text: string;
  sources: { domain: string; url: string }[];
}

const SOURCE_LINE_RE =
  /^\s*\[(\d+)\]\s*\[([^\]\n]{1,120})\]\((https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[A-Za-z0-9_\-=]+)\)/gm;
const CITE_RE = /(?:\[\d+(?:\s*,\s*\d+)*\])+/g;
const LINE_HEAD = 200;

/** 검색 결과 본문 1개 → 출처가 붙은 문장들. */
export function parseSearchCitations(content: string): SearchCitation[] {
  const sources = new Map<number, { domain: string; url: string }>();
  for (const m of content.matchAll(SOURCE_LINE_RE)) sources.set(Number(m[1]), { domain: m[2].trim().toLowerCase(), url: m[3] });
  if (!sources.size) return [];
  const out: SearchCitation[] = [];
  for (const line of content.replace(SOURCE_LINE_RE, "").split("\n")) {
    let from = 0;
    for (const m of line.matchAll(CITE_RE)) {
      const cited = [...m[0].matchAll(/\d+/g)].map((n) => sources.get(Number(n[0]))).filter((s) => !!s);
      if (cited.length) out.push({ text: `${line.slice(0, LINE_HEAD)} ${line.slice(from, m.index)}`, sources: cited });
      from = m.index + m[0].length;
    }
  }
  return out;
}

/** 검색 요약 **본문에 적힌 일반 주소** 하나와, 그 검색 결과가 실제로 근거로 단 같은 사이트의 경유 주소들. */
export interface WrittenUrl {
  url: string;
  /** 주소가 적힌 줄에 달린 출처. 가장 믿을 만하다. */
  sameLine: string[];
  /** 그 검색 결과의 나머지 같은 사이트 출처(주소 줄에 출처 번호가 없을 때 쓴다). */
  sameResult: string[];
}

const PLAIN_URL_RE = /https?:\/\/[^\s<>"'`)\]]+/g;
const siteOf = (host: string): string => host.toLowerCase().replace(/^(?:www\d?|m)\./, "");

/**
 * 검색 결과 본문 1개 → 본문에 글자로 적힌 주소와 같은 사이트 출처의 짝.
 *
 * search_web 은 요약 모델이 쓴 글이다. 출처 목록의 경유 주소는 검색 엔진이 붙인 진짜 근거지만, 본문에 `URL: https://…` 로 적힌 주소는
 * 요약 모델이 지어낸 것이 섞인다(2026-12-21~27 Gemini 뉴스: 본문 주소를 쓴 링크 36건 중 14건이 없는 페이지).
 */
export function parseWrittenUrls(content: string): WrittenUrl[] {
  const sources = new Map<number, { site: string; url: string }>();
  for (const m of content.matchAll(SOURCE_LINE_RE)) sources.set(Number(m[1]), { site: siteOf(m[2].trim()), url: m[3] });
  if (!sources.size) return [];
  const out: WrittenUrl[] = [];
  for (const line of content.replace(SOURCE_LINE_RE, "").split("\n")) {
    const cited = new Set([...line.matchAll(CITE_RE)].flatMap((m) => [...m[0].matchAll(/\d+/g)].map((n) => Number(n[0]))));
    for (const m of line.matchAll(PLAIN_URL_RE)) {
      const url = m[0].replace(/[.,;:*]+$/, "");
      if (url.includes("/grounding-api-redirect/")) continue;
      let site: string;
      try {
        site = siteOf(new URL(url).hostname);
      } catch {
        continue;
      }
      const mine = [...sources].filter(([, s]) => s.site === site);
      if (!mine.length) continue;
      out.push({
        url,
        sameLine: mine.filter(([n]) => cited.has(n)).map(([, s]) => s.url),
        sameResult: mine.filter(([n]) => !cited.has(n)).map(([, s]) => s.url),
      });
    }
  }
  return out;
}

const store = new Map<string, SearchCitation[]>();
const written = new Map<string, WrittenUrl[]>();

/** 대화 기록(JSONL 원문)에서 검색 결과의 문장·출처 짝을 기억한다. 같은 이름표는 새 것으로 바꾼다. */
export function rememberSearchCitations(label: string, transcriptJsonl: string): number {
  const all: SearchCitation[] = [];
  const urls: WrittenUrl[] = [];
  for (const line of transcriptJsonl.split("\n")) {
    if (!line.includes("grounding-api-redirect")) continue;
    try {
      const content = (JSON.parse(line) as { content?: unknown }).content;
      if (typeof content === "string") {
        all.push(...parseSearchCitations(content));
        urls.push(...parseWrittenUrls(content));
      }
    } catch {
      /* 깨진 줄은 건너뛴다 */
    }
  }
  store.set(label, all);
  written.set(label, urls);
  return all.length;
}

export function searchCitations(label: string): SearchCitation[] {
  return store.get(label) ?? [];
}

/** 그 호출의 검색 요약 본문에 적혀 있던 주소들. */
export function writtenUrls(label: string): WrittenUrl[] {
  return written.get(label) ?? [];
}

/** 테스트 전용. */
export function __clearSearchCitationsForTest(): void {
  store.clear();
  written.clear();
}
