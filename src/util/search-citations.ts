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

const store = new Map<string, SearchCitation[]>();

/** 대화 기록(JSONL 원문)에서 검색 결과의 문장·출처 짝을 기억한다. 같은 이름표는 새 것으로 바꾼다. */
export function rememberSearchCitations(label: string, transcriptJsonl: string): number {
  const all: SearchCitation[] = [];
  for (const line of transcriptJsonl.split("\n")) {
    if (!line.includes("grounding-api-redirect")) continue;
    try {
      const content = (JSON.parse(line) as { content?: unknown }).content;
      if (typeof content === "string") all.push(...parseSearchCitations(content));
    } catch {
      /* 깨진 줄은 건너뛴다 */
    }
  }
  store.set(label, all);
  return all.length;
}

export function searchCitations(label: string): SearchCitation[] {
  return store.get(label) ?? [];
}

/** 테스트 전용. */
export function __clearSearchCitationsForTest(): void {
  store.clear();
}
