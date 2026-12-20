/**
 * 모델 응답 JSON 의 **스키마 강제 출력**용 JSON Schema 모음.
 *
 * 지금은 Gemini(agy `--json-schema`) 경로에서만 쓴다(AgentQueryExtra.jsonSchema — 다른 경로는 무시).
 * 2026-11-25 Gemini 4 Neon 뉴스 응답의 `}` 누락처럼 형식 오류가 났던 곳이 Gemini 뿐이었고, 2026-12-07 검토에서
 * agy 1.5.25 + gemini-4-neon-high 의 스키마 출력이 엄격 JSON.parse 를 통과했다(verification/model-review-20261207 2-3절).
 * gemini-helium-high 도 agy 1.6.1 에서 발굴·뉴스·유튜브·편집 네 응답 모두 복구 없이 읽혔다(2026-12-20 미리보기).
 *
 * 규칙(실측으로 통과한 형태만 쓴다):
 * - object · array · string 과 "string|null"(`["string","null"]`)만 쓴다. enum·pattern·숫자 범위는 쓰지 않는다 —
 *   값 검증은 지금처럼 서버의 정규화(normItem·normVideo·merge 검증)가 맡는다.
 * - 모든 객체는 `additionalProperties:false` + 모든 필드 required. 없을 수 있는 값은 null 로 받는다(정규화가 이미 처리).
 * - 프롬프트의 '출력 형식' 문장과 같은 모양이어야 한다. 프롬프트를 바꾸면 여기와 테스트(llm-schemas.test.ts)도 같이 바꾼다.
 * 관대 파서(llm-json.ts)와 같은 모델 재요청(llm-json-reask.ts)은 안전망으로 그대로 둔다.
 */

type Schema = Record<string, unknown>;

const str: Schema = { type: "string" };
const strOrNull: Schema = { type: ["string", "null"] };

function obj(properties: Record<string, Schema>): Schema {
  return {
    type: "object",
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}

function arr(items: Schema): Schema {
  return { type: "array", items };
}

/** 카테고리 key 마다 같은 배열을 두는 객체. key 는 프롬프트의 카테고리 key 와 같다. */
function byKeys(keys: string[], value: Schema): Schema {
  return obj(Object.fromEntries(keys.map((k) => [k, value])));
}

/** 뉴스 큐레이션(src/news/curate.ts buildPrompt '출력 형식'). */
export function newsOutputSchema(categoryKeys: string[]): Schema {
  const item = obj({
    title: str,
    source: str,
    date: str,
    publishedAt: strOrNull,
    summary: str,
    link: strOrNull,
    related: arr(obj({ label: str, link: str })),
  });
  return obj({ categories: byKeys(categoryKeys, arr(item)), notes: strOrNull });
}

/** 유튜브 큐레이션(src/youtube/curate.ts buildPrompt '출력 형식'). */
export function youtubeOutputSchema(categoryKeys: string[]): Schema {
  const video = obj({
    title: str,
    originalTitle: strOrNull,
    channel: str,
    channelHandle: strOrNull,
    date: str,
    publishedAt: strOrNull,
    summary: str,
    url: str,
    views: strOrNull,
    duration: strOrNull,
  });
  return obj({ categories: byKeys(categoryKeys, arr(video)), notes: strOrNull });
}

/** 유튜브 채널 발굴(src/youtube/curate.ts discoverChannels). */
export function channelDiscoverySchema(categoryKeys: string[]): Schema {
  return obj({ channels: byKeys(categoryKeys, arr(str)) });
}

/**
 * 보고서 편집기(src/report/pipeline.ts buildEditorPrompt). category 는 교정할 때만 쓰는 값이라 null 을 허용한다 —
 * merge.ts 는 문자열이 아닌 category 를 '교정 없음'으로 본다.
 */
export function editorOutputSchema(): Schema {
  return obj({
    groups: arr(
      obj({
        ids: arr(str),
        representative: str,
        reason: str,
        conflict: str,
        category: strOrNull,
      })
    ),
    highlights: arr(str),
  });
}
