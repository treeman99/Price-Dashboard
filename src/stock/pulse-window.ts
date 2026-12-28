// 국내 브리핑이 읽을 펄스 구간("그 시장의 직전 브리핑 이후")과 종목별 분량 정리.
//
// 예전에는 언제나 '지금부터 24시간 전'이었다. 연휴처럼 브리핑이 쉬는 날이 끼면 앞부분 펄스가 어느 브리핑에도
// 실리지 않았다(2026-12-25 성탄절 + 주말: 12-24 17:00 → 12-28 08:00, 87시간).
//
// ── 직전 브리핑의 근거: stock_briefings ──
// 최신 스냅샷 파일과 stock_runs 는 쓸 수 없다. 스냅샷은 휴장 저장이 덮어쓰고, stock_runs 는 하루 한 행이라
// 같은 날 뒤 회차(휴장·실패 포함)가 앞 회차의 시각을 지운다. 그래서 끝까지 성공한 회차만 회차별로 따로 적는다.
//
// ── 경계 ──
// 구간은 [from, to) 이고 to 는 펄스를 **읽는 순간**이다. 이 값을 회차의 경계로 적으므로 모델이 글을 쓰는 약 10분 사이에
// 기록된 펄스는 다음 브리핑 몫이 된다. 읽기와 기록이 한 프로세스에서 동기로 돌아 틈도 겹침도 없다.
import { log } from "../util/log.ts";
import {
  getStockBriefing,
  pulseAlertsBetween,
  previousStockBriefing,
  recentStockRuns,
  saveStockBriefing,
} from "../db/repo.ts";
import { MANUAL_SLOT } from "./notify-ledger.ts";
import { isSimilarIssue, pulseStamp, pulseTimeLabel, severityRank } from "../../shared/pulse.ts";
import type { PulseAlertRecord, StockMarket } from "../../shared/types.ts";

/**
 * 직전 브리핑을 알 수 없을 때(새 DB·기록 손상) 거슬러 볼 날수. 24시간으로 접으면 연휴 뒤에 펄스가 조용히 빠지므로
 * 넉넉히 본다 — 겹쳐 싣는 쪽이 빠뜨리는 쪽보다 낫고, 분량은 종목별 상한이 막는다.
 */
export const UNKNOWN_LOOKBACK_DAYS = 7;

export interface PulseWindow {
  /** 구간 시작(포함) ISO. */
  from: string;
  /** 구간 끝(제외) ISO — 펄스를 읽은 순간. */
  to: string;
  /** briefing = 회차 기록, run = 회차 기록이 생기기 전의 실행 원장, unknown = 직전 브리핑을 모름. */
  basis: "briefing" | "run" | "unknown";
}

/** 회차 기록이 없던 시절의 마지막 성공 회차. 오늘 행은 이번 실행이 started_at 을 이미 덮어써서 쓰지 못한다. */
function legacyBriefingStart(market: StockMarket, date: string): string | null {
  for (const r of recentStockRuns(market, date)) {
    const d = r.detail as { source?: string; notifiedBySlot?: Record<string, unknown> } | null;
    if (!r.ok || d?.source !== "llm") continue; // 휴장(closed)·실패
    if (!Object.keys(d.notifiedBySlot ?? {}).some((s) => s !== MANUAL_SLOT)) continue; // 첫 회차 전 수동 갱신뿐
    return r.startedAt;
  }
  return null;
}

/** 이 회차가 읽을 구간. 같은 회차의 앞선 기록은 직전 브리핑으로 치지 않아, 다시 돌려도 제 몫을 다시 읽는다. */
export function resolvePulseWindow(market: StockMarket, date: string, slot: string, now = new Date()): PulseWindow {
  const to = now.toISOString();
  let from: string | null = null;
  let basis: PulseWindow["basis"] = "unknown";
  try {
    // 'manual' 은 첫 회차 전의 수동 갱신이라 그날 어느 회차보다도 앞이다.
    from = previousStockBriefing(market, date, slot === MANUAL_SLOT ? "" : slot);
    if (from) basis = "briefing";
    else if ((from = legacyBriefingStart(market, date))) basis = "run";
  } catch (e) {
    log.warn(`직전 브리핑 조회 실패 [${market}]: ${(e as Error).message}`);
  }
  const ms = from ? Date.parse(from) : NaN;
  if (Number.isFinite(ms) && ms < now.getTime()) return { from: new Date(ms).toISOString(), to, basis };

  log.warn(
    `직전 브리핑 시각을 알 수 없음 [${market}] ${date} ${slot}${from ? ` (기록값 ${from})` : ""} → ` +
      `최근 ${UNKNOWN_LOOKBACK_DAYS}일 펄스를 읽는다`
  );
  return { from: new Date(now.getTime() - UNKNOWN_LOOKBACK_DAYS * 86_400_000).toISOString(), to, basis: "unknown" };
}

export function readPulses(w: PulseWindow): PulseAlertRecord[] {
  return pulseAlertsBetween(w.from, w.to);
}

/**
 * 성공한 회차의 경계를 적는다. 다음 브리핑은 여기서부터 읽는다.
 *
 * 이미 발송까지 끝난 회차를 다시 돌리면(수동 갱신) 화면만 바뀌고 메일은 나가지 않는다. 그때 경계를 옮기면 그 사이 펄스가
 * 어느 메일에도 실리지 않으므로 **처음 기록을 지킨다.** 이번 실행이 새로 발송했을 때(delivered)만 옮긴다.
 */
export function recordBriefing(
  market: StockMarket,
  date: string,
  slot: string,
  w: PulseWindow,
  delivered: boolean
): void {
  if (slot === MANUAL_SLOT) return; // 곧 오는 첫 회차가 발송본이다
  if (!delivered && getStockBriefing(market, date, slot)) return;
  saveStockBriefing({ market, date, slot, pulseFrom: w.from, pulseTo: w.to });
}

/** 한 종목에 싣는 펄스 수. 24시간 창 시절의 상한을 그대로 쓴다 — 줄이면 평일 브리핑이 지금보다 빈약해진다. */
export const PULSE_NOTES_PER_SYMBOL = 8;
/**
 * 종목 없는 거시·섹터 펄스 묶음에 싣는 수. 2026-09-28~12-24 의 국내 회차에 쌓인 것은 최대 5건이라 그 두 배로 잡았다 —
 * 평소 회차는 줄지 않고 긴 연휴(하루 최대 8건)에만 걸린다.
 */
export const MACRO_PULSE_NOTES = 10;
/** 그중 강도와 상관없이 최신 순으로 먼저 채우는 자리. 없으면 연휴 첫날의 '중요'가 방금 나온 소식을 다 밀어낸다. */
const NEWEST_FIRST = 3;

interface PulseGroup {
  /** 대표 = 가장 최근 기록. 같은 사건은 나중 문장이 현재 상태다. */
  latest: PulseAlertRecord;
  oldest: PulseAlertRecord;
  severity: number;
  count: number;
}

/** 같은 사건끼리 묶는다(펄스 게이트의 중복 판정과 같은 기준). 방향이 뒤집힌 소식은 새 소식이라 합치지 않는다. */
function groupSameIssue(newestFirst: PulseAlertRecord[]): PulseGroup[] {
  const groups: PulseGroup[] = [];
  for (const r of newestFirst) {
    const g = groups.find(
      ({ latest: l }) =>
        l.impact.direction === r.impact.direction &&
        (l.fingerprint === r.fingerprint || isSimilarIssue(l.impact.headline, r.impact.headline))
    );
    if (!g) {
      groups.push({ latest: r, oldest: r, severity: severityRank(r.impact.severity), count: 1 });
      continue;
    }
    g.oldest = r;
    g.severity = Math.max(g.severity, severityRank(r.impact.severity));
    g.count++;
  }
  return groups;
}

/**
 * 한 묶음(종목 하나 또는 거시·섹터)의 펄스 → 프롬프트 줄. 상한 이하면 하나도 손대지 않는다.
 * 넘으면 같은 사건을 합치고, 그래도 넘으면 최신 몇 건과 강도 높은 것을 남긴 뒤 줄인 건수를 마지막 줄에 적는다.
 */
export function pulseNoteLines(newestFirst: PulseAlertRecord[], cap: number): string[] {
  const { rows, tail } = noteRows(newestFirst, cap);
  return [...rows.map((r) => r.line), ...tail];
}

/** 거시·섹터 묶음. 모델이 뉴스와 겹치는 소식을 가리킬 수 있게 줄마다 [P1]… 을 붙인다. Pn 은 pulses[n-1](합친 줄이면 그중 최신)이다. */
export function labeledPulseNotes(newestFirst: PulseAlertRecord[], cap: number): { lines: string[]; pulses: PulseAlertRecord[] } {
  const { rows, tail } = noteRows(newestFirst, cap);
  return { lines: [...rows.map((r, i) => `[P${i + 1}] ${r.line}`), ...tail], pulses: rows.map((r) => r.pulse) };
}

function noteRows(
  newestFirst: PulseAlertRecord[],
  cap: number
): { rows: { line: string; pulse: PulseAlertRecord }[]; tail: string[] } {
  const line = (r: PulseAlertRecord) =>
    `${pulseStamp(r.createdAt)} ${r.impact.headline}${r.status === "sent" ? " (문자 발송됨)" : ""}`;
  if (newestFirst.length <= cap) return { rows: newestFirst.map((r) => ({ line: line(r), pulse: r })), tail: [] };

  const groups = groupSameIssue(newestFirst);
  const newest = groups.slice(0, Math.min(NEWEST_FIRST, cap));
  // sort 는 안정 정렬이라 강도가 같으면 최신 순서가 유지된다.
  const strongest = groups.slice(newest.length).sort((a, b) => b.severity - a.severity);
  const kept = new Set([...newest, ...strongest.slice(0, cap - newest.length)]);

  const rows = groups
    .filter((g) => kept.has(g))
    .map((g) => ({
      pulse: g.latest,
      line: g.count > 1 ? `${line(g.latest)} (같은 소식 ${g.count}건, 처음 ${pulseTimeLabel(g.oldest.createdAt)})` : line(g.latest),
    }));
  const merged = newestFirst.length - groups.length;
  const omitted = groups.filter((g) => !kept.has(g)).reduce((n, g) => n + g.count, 0);
  const how = [
    merged ? `같은 소식 ${merged}건은 합침` : "",
    omitted ? `중요도·최신순에서 밀린 ${omitted}건은 생략` : "",
  ].filter(Boolean);
  return { rows, tail: [`※ 전체 ${newestFirst.length}건을 ${rows.length}줄로 줄임(${how.join(", ")})`] };
}
