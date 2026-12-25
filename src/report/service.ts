/**
 * 세 모델 통합 보고서 — price 서버 쪽 실행기(수집기 번들에는 들어가지 않는다).
 *
 * price 스케줄러가 '보고서' 일정(기본 09:00·17:00)마다 Orca IT News 봇 홈에 배포된 수집기
 * (`~/.orca/bots/it-news/daily-news/collector/daily-report.mjs`)를 자식 프로세스로 실행하고, 결과 파일을 읽어
 * 켜 둔 채널로 보고서를 메일·문자로 보낸다(같은 실행은 한 번만). 2026-11-23 부터 뉴스·유튜브 탭은 없고
 * '보고서' 탭이 유일한 화면이다 — 탭 스냅샷 반영은 하지 않는다. 화면용으로는 실행별 report.json 위에
 * 사용자 동작(카테고리 이동 오버레이, 본영상·제외·차단 상태)을 얹어 돌려준다.
 *
 * 왜 price 가 직접 실행하나(Orca 자동화·웹훅 대신): 중간에 LLM 단계가 없어 결정적이고, Orca 앱이 꺼져 있어도
 * 돌며, 결과를 price 가 바로 읽는다. 비밀값도 필요 없다 — 자식 프로세스에는 실행에 필요한 기본 환경 변수만 넘기고
 * `.env` 에서 읽은 값(메일·네이버 키 등)은 넘기지 않는다.
 *
 * 다른 실행(예: 아직 켜져 있는 Orca 자동화)이 수집기 잠금을 쥐고 있으면(종료 코드 3) 그 실행이 끝나길 기다렸다가
 * 그 결과를 이어받는다 — 같은 시각에 30분짜리 수집을 두 번 돌리지 않는다.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.ts";
import { log } from "../util/log.ts";
import {
  deliverReport,
  reportChannels,
  smsRetryScheduleText,
  SMS_RETRY_DELAYS_MIN,
  type DeliverOptions,
  type DeliveryResult,
  type MailJournal,
  type ReportChannel,
} from "./deliver.ts";
import { reportEntryKey } from "./output.ts";
import { applyLinkResolutions, readLinkResolutions } from "./link-resolutions.ts";
import { loadCategories as loadNewsCategories } from "../news/categories.ts";
import { loadCategories as loadYoutubeCategories } from "../youtube/categories.ts";
import { buildDomainMatcher } from "../news/excluded.ts";
import { addNewsReclass } from "../news/reclass.ts";
import { addReclass } from "../youtube/reclass.ts";
import { buildBlockMatcher } from "../youtube/blocklist.ts";
import { buildDismissMatcher } from "../youtube/dismissed.ts";
import { activeWatched } from "../youtube/watched.ts";
import { DAILY_REPORT_MAIL_KINDS, DAILY_REPORT_MAIL_LABEL } from "../../shared/report.ts";
import { isRecommendedChannel } from "../../shared/youtube.ts";
import type {
  DailyReportAttempt,
  DailyReportDeliveryFailures,
  DailyReportEntryView,
  DailyReportJson,
  DailyReportListResponse,
  DailyReportMailKind,
  DailyReportMailState,
  DailyReportModelOutcome,
  DailyReportRunSummary,
  DailyReportRunView,
  DailyReportSection,
} from "../../shared/report.ts";
import { getTabSettings } from "../settings/tab-settings.ts";

export type ReportTrigger = "schedule" | "catchup" | "manual";

const DATA_DIR = path.dirname(config.dbPath);
/** price 가 마지막으로 돌린 보고서 실행의 결과(catch-up·백오프·화면 판정용). 새 파일 — 기존 상태 파일과 무관. */
const ATTEMPT_PATH = path.join(DATA_DIR, "daily-report-attempt.json");
/** 실행별 발송 기록(같은 실행을 두 번 보내지 않는다). */
const DELIVERY_PATH = path.join(DATA_DIR, "daily-report-delivery.json");
/** 보고서 화면의 카테고리 이동 오버레이(실행별·항목별). 학습 기록(*-reclass.json)과 별도로 화면 반영용. */
const MOVES_PATH = path.join(DATA_DIR, "report-moves.json");
const DELIVERY_KEEP = 200;
/** 서비스가 다시 뜰 때, 이 시간 안에 시작한 발송에 못 보낸 메일이 남아 있으면 그것만 이어 보낸다. */
const MAIL_RESUME_MAX_AGE_MS = 12 * 3_600_000;
/** 잠금 해제를 확인하는 간격(다른 실행 결과를 이어받을 때). */
const LOCK_POLL_MS = 20_000;
/** 실행 ID 형식(수집기 newRunId). 경로 조립 전에 반드시 확인한다. */
const RUN_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{4}$/;

export interface CollectorRun {
  code: number | null;
  stdout: string;
  stderrTail: string;
  timedOut: boolean;
  spawnError: string | null;
}

export interface ReportServiceDeps {
  now(): Date;
  /** 수집기 실행. args 는 수집기 인자(노드·진입 파일 제외). */
  runCollector(args: string[], timeoutMs: number): Promise<CollectorRun>;
  sleep(ms: number): Promise<void>;
  deliver(r: DailyReportJson, opts?: DeliverOptions, journal?: MailJournal): Promise<DeliveryResult>;
}

function readJson<T>(file: string): T | null {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (e) {
    log.warn(`보고서 파일 읽기 실패(${path.basename(file)}): ${(e as Error).message}`);
    return null;
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function runsDir(): string {
  return path.join(config.dailyReport.dir, "runs");
}

/**
 * 실행의 구조화 보고서 — report.json 위에 경유 주소 풀이 기록(link-resolutions.json, 지난 실행용)을 덧씌운 것.
 * 원본 report.json 은 고치지 않는다.
 */
function readRunReport(runId: string): DailyReportJson | null {
  const dir = path.join(runsDir(), runId);
  const report = readJson<DailyReportJson>(path.join(dir, "report.json"));
  return report ? applyLinkResolutions(report, readLinkResolutions(dir)) : null;
}

export function isValidRunId(id: unknown): id is string {
  return typeof id === "string" && RUN_ID_RE.test(id);
}

// ── 수집기 실행 ──────────────────────────────────────────────────────────────

/**
 * 자식 프로세스 환경: 실행에 필요한 기본 변수만 넘긴다(허용 목록). price 는 dotenv 로 `.env` 를 process.env 에
 * 올려 두므로 통째로 넘기면 메일 OAuth·네이버 키·ANTHROPIC_API_KEY 까지 수집기로 새어 나간다.
 * PATH 에는 Homebrew 경로를 보탠다 — launchd 서비스의 PATH 가 짧아도 codex 를 찾게.
 */
export function collectorEnv(src: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allow = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "__CF_USER_TEXT_ENCODING"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of allow) if (src[k]) env[k] = src[k];
  env.HOME ??= os.homedir();
  env.LANG ??= "ko_KR.UTF-8";
  const base = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  env.PATH = [...new Set([...(src.PATH ?? "").split(":").filter(Boolean), ...base])].join(":");
  return env;
}

/** 실제 실행기. 프로세스 그룹으로 띄워, 시간 초과 시 수집기가 띄운 모델 CLI 까지 함께 끝낸다. */
function spawnCollector(args: string[], timeoutMs: number): Promise<CollectorRun> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const done = (r: CollectorRun) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, [config.dailyReport.collector, ...args], {
        cwd: "/",
        env: collectorEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (e) {
      done({ code: null, stdout: "", stderrTail: "", timedOut: false, spawnError: (e as Error).message });
      return;
    }
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        /* 이미 끝남 */
      }
    };
    child.stdout?.on("data", (d: Buffer) => {
      stdout = (stdout + d.toString("utf8")).slice(-200_000);
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-8_000);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      log.warn(`통합 보고서 수집기 시간 초과(${Math.round(timeoutMs / 60_000)}분) → 종료`);
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 15_000).unref();
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      done({ code: null, stdout, stderrTail: stderr, timedOut, spawnError: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderrTail: stderr, timedOut, spawnError: null });
    });
  });
}

const REAL_DEPS: ReportServiceDeps = {
  now: () => new Date(),
  runCollector: spawnCollector,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  deliver: (r, o, j) => deliverReport(r, o, j),
};

/** stdout 의 마지막 JSON 줄(수집기 결과). */
function lastJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout.trim().split("\n").reverse();
  for (const l of lines) {
    const t = l.trim();
    if (!t.startsWith("{")) continue;
    try {
      return JSON.parse(t) as Record<string, unknown>;
    } catch {
      /* 다음 줄 */
    }
  }
  return null;
}

// ── 시도 기록·발송 기록 ──────────────────────────────────────────────────────

let attemptMemo: DailyReportAttempt | null | undefined;

export function getReportLastAttempt(): DailyReportAttempt | null {
  if (attemptMemo === undefined) attemptMemo = readJson<DailyReportAttempt>(ATTEMPT_PATH);
  return attemptMemo ?? null;
}

function recordAttempt(a: DailyReportAttempt): void {
  attemptMemo = a;
  try {
    writeJsonAtomic(ATTEMPT_PATH, a);
  } catch (e) {
    log.warn(`보고서 시도 기록 저장 실패: ${(e as Error).message}`);
  }
}

/**
 * 실행별 발송 기록(data/daily-report-delivery.json): 보낸 채널 → 보낸 시각, 그리고 2026-12-06 부터 `failed`(보내려다
 * 실패한 채널 → 시각·사유). 같은 채널을 나중에 다시 보내 성공하면 그 채널의 실패는 지운다.
 * 2026-12-25 부터 메일이 두 통이라 `mailRound` 에 메일별 상태를 함께 적는다. `email` 은 보내야 할 메일을 모두 보낸
 * 시각이다 — 뜻이 예전과 같아서, mailRound 없이 `email` 만 있는 예전 기록은 그대로 '다 보낸 회차'이고 예전 코드로
 * 되돌려도 이 파일을 읽을 수 있다.
 */
interface DeliveryRecord extends Partial<Record<ReportChannel, string>> {
  failed?: DailyReportDeliveryFailures;
  mailRound?: MailRound;
}
/** 한 번의 메일 발송(사용자가 다시 보내면 새로 시작한다). mails: 보낼 메일 → 보낸 시각, 아직이면 null. */
interface MailRound {
  startedAt: string;
  mails: Partial<Record<DailyReportMailKind, string | null>>;
}
type DeliveryLedger = Record<string, DeliveryRecord>;

function readDelivery(): DeliveryLedger {
  return readJson<DeliveryLedger>(DELIVERY_PATH) ?? {};
}

const CHANNELS: ReportChannel[] = ["email", "imessage"];

/** 보낸 채널만(화면의 delivered). */
function sentOf(rec: DeliveryRecord | undefined): Partial<Record<ReportChannel, string>> {
  const out: Partial<Record<ReportChannel, string>> = {};
  for (const c of CHANNELS) if (typeof rec?.[c] === "string") out[c] = rec[c];
  return out;
}

/**
 * 메일별 상태(예전 기록이면 undefined). 이 발송을 시작한 뒤에 `email` 이 적혔으면 다 보낸 것이다 — 되돌린 예전 코드가
 * 한 통으로 보낸 경우에도 다시 보내지 않게.
 */
function mailsOf(rec: DeliveryRecord | undefined): DailyReportMailState[] | undefined {
  const round = rec?.mailRound;
  if (!round?.mails) return undefined;
  const doneAt = rec?.email && rec.email >= round.startedAt ? rec.email : null;
  return DAILY_REPORT_MAIL_KINDS.filter((k) => k in round.mails).map((kind) => ({ kind, sentAt: round.mails[kind] ?? doneAt }));
}

/** 시작했지만 아직 못 보낸 메일. */
function pendingMails(rec: DeliveryRecord | undefined): DailyReportMailKind[] {
  return (mailsOf(rec) ?? []).filter((m) => !m.sentAt).map((m) => m.kind);
}

/** 아직 해결되지 않은 실패(그 채널을 보낸 기록이 없거나, 다시 보내던 메일이 남았을 때만). 없으면 undefined. */
function failuresOf(rec: DeliveryRecord | undefined): DailyReportDeliveryFailures | undefined {
  const out: DailyReportDeliveryFailures = {};
  for (const c of CHANNELS) {
    const f = rec?.failed?.[c];
    if (f && (!rec?.[c] || (c === "email" && pendingMails(rec).length))) out[c] = f;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 한 실행의 발송 기록을 고쳐 바로 저장한다. */
function updateDelivery(runId: string, change: (rec: DeliveryRecord) => void): void {
  const all = readDelivery();
  const rec: DeliveryRecord = { ...all[runId] };
  change(rec);
  all[runId] = rec;
  const keep = Object.keys(all).sort().slice(-DELIVERY_KEEP);
  try {
    writeJsonAtomic(DELIVERY_PATH, Object.fromEntries(keep.map((k) => [k, all[k]])));
  } catch (e) {
    log.warn(`보고서 발송 기록 저장 실패: ${(e as Error).message}`);
  }
}

function noteDelivered(runId: string, d: Pick<DeliveryResult, "sent"> & { failed?: DeliveryResult["failed"] }, now = new Date()): void {
  const failed = d.failed ?? {};
  if (!Object.keys(d.sent).length && !Object.keys(failed).length) return;
  updateDelivery(runId, (rec) => {
    Object.assign(rec, d.sent);
    const failures: DailyReportDeliveryFailures = { ...rec.failed };
    for (const c of CHANNELS) {
      if (d.sent[c]) delete failures[c];
      else if (failed[c]) failures[c] = { at: now.toISOString(), reason: failed[c]!.slice(0, 500) };
    }
    if (Object.keys(failures).length) rec.failed = failures;
    else delete rec.failed;
  });
}

/** 지금 메일을 보내는 중인 실행 — 자동 재시도와 화면의 '메일로 보내기'가 겹쳐 같은 메일이 두 번 나가지 않게 한다. */
const mailBusy = new Set<string>();

/** 이 실행의 메일별 발송 기록. 못 보낸 메일이 남아 있으면 그것만, 아니면(처음이거나 다 보낸 뒤) 모두 보내게 한다. */
function mailJournal(runId: string): MailJournal {
  return {
    begin(kinds) {
      if (mailBusy.has(runId)) return null;
      mailBusy.add(runId);
      const left = pendingMails(readDelivery()[runId]);
      if (left.length) return left;
      updateDelivery(runId, (rec) => {
        rec.mailRound = { startedAt: new Date().toISOString(), mails: Object.fromEntries(kinds.map((k) => [k, null])) };
      });
      return kinds;
    },
    sent(kind, at) {
      updateDelivery(runId, (rec) => {
        if (!rec.mailRound) return;
        rec.mailRound = { ...rec.mailRound, mails: { ...rec.mailRound.mails, [kind]: at } };
        // 마지막 메일이면 여기서 바로 완료로 적는다 — 뒤이은 기록 전에 꺼져도 다시 보내지 않는다.
        if (!pendingMails(rec).length) rec.email = at;
      });
    },
    end() {
      mailBusy.delete(runId);
    },
  };
}

/**
 * 보관 기간이 지나 봇 홈에서 정리된 실행(runs/<runId>/ 가 없어진 실행)의 발송 기록·카테고리 이동 오버레이를 지운다
 * (2026-11-28, 기본 7일). 실행 폴더 자체는 수집기가 정리한다(retention.ts) — 여기서는 price 쪽 기록만 맞춘다.
 *
 * 남기는 것: 실행 폴더가 아직 있는 실행(최신·직전 성공 실행 포함), latest.json·마지막 시도가 가리키는 실행, 보관 기간
 * 안에 시작한 실행, 실행 ID 모양이 아닌 키. 발송 중복 방지는 '이번에 끝난(또는 이어받은) 실행'의 기록만 보므로
 * (finishRun) 폴더가 없어진 옛 실행의 기록을 지워도 같은 보고서가 다시 나가지 않는다 — 그 실행은 report.json 이 없어
 * 발송 자체가 불가능하다. runs/ 를 읽지 못하면(봇 홈 경로 문제 등) 아무것도 지우지 않는다.
 */
export function pruneReportLedgers(now = new Date()): { delivery: string[]; moves: string[] } {
  const out = { delivery: [] as string[], moves: [] as string[] };
  let existing: Set<string>;
  try {
    existing = new Set(fs.readdirSync(runsDir()).filter(isValidRunId));
  } catch {
    return out;
  }
  const days = getTabSettings().report.retentionDays;
  const cutoff = now.getTime() - days * 86_400_000;
  const latest = readJson<{ runId?: string; lastSuccessRunId?: string }>(path.join(config.dailyReport.dir, "latest.json"));
  const protect = new Set([latest?.runId, latest?.lastSuccessRunId, getReportLastAttempt()?.runId].filter(isValidRunId));
  const stale = (id: string) => {
    if (!isValidRunId(id) || existing.has(id) || protect.has(id)) return false;
    const t = Date.parse(runIdTime(id));
    return Number.isFinite(t) && t < cutoff;
  };
  const prune = <T,>(file: string, ledger: Record<string, T>, removed: string[]) => {
    const drop = Object.keys(ledger).filter(stale);
    if (!drop.length) return;
    for (const id of drop) delete ledger[id];
    try {
      writeJsonAtomic(file, ledger);
      removed.push(...drop);
    } catch (e) {
      log.warn(`보고서 기록 정리 실패(${path.basename(file)}): ${(e as Error).message}`);
    }
  };
  prune(DELIVERY_PATH, readDelivery(), out.delivery);
  prune(MOVES_PATH, readMoves(), out.moves);
  if (out.delivery.length || out.moves.length) {
    log.info(
      `보고서 기록 정리(${days}일 보관, 실행 폴더가 정리된 실행): 발송 기록 ${out.delivery.length}건 · 카테고리 이동 ${out.moves.length}건`
    );
  }
  return out;
}

// ── 실행 ────────────────────────────────────────────────────────────────────

let running: { trigger: ReportTrigger; startedAt: string } | null = null;

export function isReportRunning(): boolean {
  return running !== null;
}

/**
 * 이 실행 결과를 자동으로 보낼까. 빈 보고서(새 항목 0건)는 보내지 않는다 — 하루 두 번 '새 항목 없음'만 오면
 * 사람은 곧 읽지 않게 된다. 실패 보고서는 연속 실패의 첫 회만 보낸다(백오프 재시도마다 실패 메일이 쌓이지 않게).
 */
export function shouldAutoDeliver(r: DailyReportJson, prev: DailyReportAttempt | null): boolean {
  if (!r.ok) return prev?.ok !== false;
  const items = r.news.reduce((a, s) => a + s.items.length, 0) + r.youtube.reduce((a, s) => a + s.items.length, 0);
  return items + r.seedsOnly.length > 0 || r.models.some((m) => m.outcome === "skipped-error");
}

/**
 * 다른 실행이 잠금을 쥐고 있을 때: 끝날 때까지 기다렸다가, **우리가 시작한 뒤 끝난** 실행이면 그 실행 ID.
 * 오래된 실행이나 이미 처리한 실행은 이어받지 않는다(같은 보고서를 두 번 반영·발송하지 않게).
 */
async function waitAndAdopt(startedAt: string, timeoutMs: number, deps: ReportServiceDeps): Promise<string | null> {
  const lock = path.join(config.dailyReport.dir, ".run.lock");
  const deadline = deps.now().getTime() + timeoutMs;
  log.info("통합 보고서: 다른 실행(Orca 자동화 등)이 진행 중 — 끝나면 그 결과를 이어받습니다");
  while (fs.existsSync(lock) && deps.now().getTime() < deadline) await deps.sleep(LOCK_POLL_MS);
  if (fs.existsSync(lock)) return null;
  const latest = readJson<{ runId?: string; finishedAt?: string }>(path.join(config.dailyReport.dir, "latest.json"));
  if (!isValidRunId(latest?.runId) || !latest?.finishedAt) return null;
  if (Date.parse(latest.finishedAt) < Date.parse(startedAt)) return null;
  if (getReportLastAttempt()?.runId === latest.runId) return null;
  return latest.runId;
}

/** 수집기가 남긴 실행 결과를 탭·발송에 반영한다. */
async function finishRun(
  runId: string,
  trigger: ReportTrigger,
  startedAt: string,
  adopted: boolean,
  deps: ReportServiceDeps
): Promise<DailyReportAttempt> {
  const report = readRunReport(runId);
  const finishedAt = () => deps.now().toISOString();
  if (!report) {
    const error = "보고서 결과(report.json)를 찾지 못했습니다 — 수집기 배포 버전을 확인하세요.";
    return { at: startedAt, finishedAt: finishedAt(), trigger, ok: false, runId, adopted, error };
  }

  // 발송 — 같은 실행은 한 번만(이어받은 실행 포함). 실패만 기록된 실행(보낸 채널 없음)은 예전처럼 '안 보낸 실행'이다.
  if (!Object.keys(sentOf(readDelivery()[runId])).length) {
    if (shouldAutoDeliver(report, getReportLastAttempt())) {
      const d = await deps.deliver(report, { smsAutoRetry: true }, mailJournal(runId));
      const retrySms = !!(d.smsRetryable && d.failed.imessage);
      const planned = (reason: string) => `${reason} (${smsRetryScheduleText()} 자동 재시도 예정)`;
      const failed = { ...d.failed };
      if (retrySms) failed.imessage = planned(d.failed.imessage!);
      if (d.failed.email) failed.email = planned(d.failed.email);
      noteDelivered(runId, { sent: d.sent, failed });
      if (retrySms) startRetries("문자", runId, smsRetryLoop(runId, deps));
      if (d.failed.email) startRetries("메일", runId, mailRetryLoop(runId, deps));
    } else {
      log.info(`통합 보고서 발송 생략 [${runId}] — ${report.ok ? "새 항목 없음" : "연속 실패(첫 회만 알림)"}`);
    }
  }

  return {
    at: startedAt,
    finishedAt: finishedAt(),
    trigger,
    ok: report.ok,
    runId,
    adopted,
    error: report.ok ? null : "세 모델이 모두 건너뛰었습니다(보고서 탭에서 모델별 사유 확인)",
  };
}

// ── 문자 자동 재시도(2026-12-08) ─────────────────────────────────────────────────────────
//
// 정시 보고서 문자가 메시지 앱 시간 초과 같은 '다시 보내 볼 만한' 오류로 같은 회차 즉시 복구까지 실패하면, 보고서 실행은
// 그대로 끝내고(메일·탭 갱신·LLM 슬롯 반납을 붙잡지 않음) 백그라운드에서 SMS_RETRY_DELAYS_MIN 간격으로 문자만 다시 보낸다.
// 재시도는 메시지 앱을 늘 재시작하는 기준(restart: always)으로 보낸다. 그사이 사용자가 [문자로 보내기]로 보냈거나 보고서 탭
// 문자 스위치를 껐으면 멈춘다. 성공하면 실패 표시가 지워지고, 끝까지 실패하면 마지막 사유가 남는다(메일 안내는 이미 나갔다).
// 서비스가 재시작되면 남은 재시도는 사라진다(실패 표시는 남아 [문자로 보내기]로 보낼 수 있다).

const retries = new Set<Promise<void>>();

function startRetries(label: string, runId: string, loop: Promise<void>): void {
  const p: Promise<void> = loop
    .catch((e) => log.warn(`보고서 ${label} 자동 재시도 예외 [${runId}]: ${(e as Error).message}`))
    .finally(() => retries.delete(p));
  retries.add(p);
}

async function smsRetryLoop(runId: string, deps: ReportServiceDeps): Promise<void> {
  const delays = SMS_RETRY_DELAYS_MIN;
  log.info(`보고서 문자 자동 재시도 예약 [${runId}] — ${smsRetryScheduleText()}`);
  for (let i = 0; i < delays.length; i++) {
    await deps.sleep(delays[i] * 60_000);
    const n = `${i + 1}/${delays.length}`;
    if (readDelivery()[runId]?.imessage) {
      log.info(`보고서 문자 자동 재시도 ${n} 생략 [${runId}] — 이미 보냈습니다`);
      return;
    }
    if (!reportChannels().imessage.enabled) {
      log.info(`보고서 문자 자동 재시도 ${n} 생략 [${runId}] — 보고서 탭 문자 알림이 꺼졌습니다`);
      return;
    }
    const report = readRunReport(runId);
    if (!report) return;
    const d = await deps.deliver(report, { only: ["imessage"], smsAutoRetry: true, smsRestart: "always" });
    if (d.sent.imessage) {
      noteDelivered(runId, d);
      log.info(`보고서 문자 자동 재시도 ${n} 성공 [${runId}]`);
      return;
    }
    const reason = d.failed.imessage ?? d.skipped.imessage;
    const last = i === delays.length - 1 || !d.smsRetryable;
    const next = last ? "더 시도하지 않음 — 보고서 탭 [문자로 보내기]로 다시 보낼 수 있습니다" : `${delays[i + 1]}분 뒤 다시 시도`;
    if (d.failed.imessage) noteDelivered(runId, { sent: {}, failed: { imessage: `${d.failed.imessage} (자동 재시도 ${n} 실패, ${next})` } });
    log.warn(`보고서 문자 자동 재시도 ${n} 실패 [${runId}]: ${reason ?? "알 수 없음"} — ${next}`);
    if (last) return;
  }
}

// ── 메일 자동 재시도·이어 보내기(2026-12-25) ──────────────────────────────────────────────
//
// 한 회차가 메일 두 통이라 한 통만 실패할 수 있다. 못 보낸 메일만 문자와 같은 간격으로 다시 보내고, 두 메일 사이나 재시도를
// 기다리는 중에 서비스가 꺼졌으면 다시 뜰 때 이어 보낸다. 무엇을 보냈는지는 발송 기록(mailRound)만 보고 판단하므로 이미 보낸
// 메일은 다시 나가지 않고, mailRound 가 없는 예전 기록은 건드리지 않는다. 그사이 사용자가 보냈거나 메일 스위치를 껐으면 멈춘다.

const mailNames = (kinds: DailyReportMailKind[]) => kinds.map((k) => DAILY_REPORT_MAIL_LABEL[k]).join("·");

async function mailRetryLoop(runId: string, deps: ReportServiceDeps): Promise<void> {
  const delays = SMS_RETRY_DELAYS_MIN;
  log.info(`보고서 메일 자동 재시도 예약 [${runId}] — ${smsRetryScheduleText()}`);
  for (let i = 0; i < delays.length; i++) {
    await deps.sleep(delays[i] * 60_000);
    const n = `${i + 1}/${delays.length}`;
    const left = pendingMails(readDelivery()[runId]);
    if (!left.length || !reportChannels().email.enabled) {
      log.info(`보고서 메일 자동 재시도 ${n} 생략 [${runId}] — ${left.length ? "보고서 탭 메일 알림이 꺼졌습니다" : "남은 메일이 없습니다"}`);
      return;
    }
    const report = readRunReport(runId);
    if (!report) return;
    const d = await deps.deliver(report, { only: ["email"] }, mailJournal(runId));
    if (d.sent.email) {
      noteDelivered(runId, d);
      log.info(`보고서 메일 자동 재시도 ${n} 성공 [${runId}] — ${mailNames(left)}`);
      return;
    }
    const next =
      i === delays.length - 1 ? "더 시도하지 않음 — 보고서 탭 [메일로 보내기]로 다시 보낼 수 있습니다" : `${delays[i + 1]}분 뒤 다시 시도`;
    if (d.failed.email) noteDelivered(runId, { sent: {}, failed: { email: `${d.failed.email} (자동 재시도 ${n} 실패, ${next})` } });
    log.warn(`보고서 메일 자동 재시도 ${n} 실패 [${runId}]: ${d.failed.email ?? d.skipped.email ?? "알 수 없음"} — ${next}`);
  }
}

/** 서비스가 뜰 때 한 번 — 끝내지 못한 메일 발송이 있으면 못 보낸 메일만 이어 보낸다. throw 하지 않는다. */
export async function resumePendingMails(deps: ReportServiceDeps = REAL_DEPS): Promise<void> {
  try {
    for (const [runId, rec] of Object.entries(readDelivery())) {
      const left = pendingMails(rec);
      if (!isValidRunId(runId) || !left.length) continue;
      const age = deps.now().getTime() - Date.parse(rec.mailRound!.startedAt);
      if (!(age <= MAIL_RESUME_MAX_AGE_MS) || !reportChannels().email.enabled) continue;
      const report = readRunReport(runId);
      if (!report) continue;
      log.info(`보고서 메일 이어 보내기 [${runId}] — 못 보낸 메일: ${mailNames(left)}`);
      const d = await deps.deliver(report, { only: ["email"] }, mailJournal(runId));
      noteDelivered(runId, d);
      if (d.failed.email) startRetries("메일", runId, mailRetryLoop(runId, deps));
    }
  } catch (e) {
    log.warn(`보고서 메일 이어 보내기 예외: ${(e as Error).message}`);
  }
}

/** 테스트 전용 — 진행 중인 문자·메일 자동 재시도가 모두 끝날 때까지 기다린다. */
export async function __waitRetriesForTest(): Promise<void> {
  while (retries.size) await Promise.all([...retries]);
}

async function execute(trigger: ReportTrigger, startedAt: string, deps: ReportServiceDeps): Promise<DailyReportAttempt> {
  const fail = (error: string, runId: string | null = null): DailyReportAttempt => ({
    at: startedAt,
    finishedAt: deps.now().toISOString(),
    trigger,
    ok: false,
    runId,
    adopted: false,
    error,
  });
  if (!fs.existsSync(config.dailyReport.collector)) {
    return fail(`수집기가 없습니다(${config.dailyReport.collector}) — 저장소에서 npm run daily:report:bundle 로 배포하세요.`);
  }
  const timeoutMs = config.dailyReport.timeoutMin * 60_000;
  const args = ["--source-data", DATA_DIR, "--output", config.dailyReport.dir, "--trigger", `price:${trigger}`];
  log.info(`통합 보고서 수집기 실행 [${trigger}] — 세 모델 동시 취합(30분 안팎)`);
  const res = await deps.runCollector(args, timeoutMs);
  const json = lastJsonLine(res.stdout);
  const runId = isValidRunId(json?.runId) ? json.runId : null;

  if (res.code === 3) {
    const other = await waitAndAdopt(startedAt, timeoutMs, deps);
    if (!other) return fail("다른 보고서 실행이 진행 중이었고, 끝난 뒤 이어받을 새 결과를 찾지 못했습니다.");
    log.info(`통합 보고서: 다른 실행 결과를 이어받음 (${other})`);
    return finishRun(other, trigger, startedAt, true, deps);
  }
  if (res.spawnError) return fail(`수집기 실행 실패: ${res.spawnError}`);
  if (res.timedOut) return fail(`수집기가 ${config.dailyReport.timeoutMin}분 안에 끝나지 않아 중단했습니다.`, runId);
  if (!runId) {
    const tail = res.stderrTail.trim().split("\n").slice(-1)[0] ?? "";
    return fail(`수집기 오류(종료 코드 ${res.code}): ${String(json?.error ?? tail).slice(0, 300)}`);
  }
  return finishRun(runId, trigger, startedAt, false, deps);
}

/**
 * 통합 보고서 1회. 이미 실행 중이면 null(아무것도 하지 않는다). **throw 하지 않는다** — 실패도 시도 기록으로 남긴다.
 * 스케줄러·수동 라우트는 전역 LLM 슬롯 안에서 이 함수를 부른다(세 모델이 동시에 도는 무거운 작업이다).
 */
export async function runDailyReportJob(
  trigger: ReportTrigger,
  deps: ReportServiceDeps = REAL_DEPS
): Promise<DailyReportAttempt | null> {
  if (running) {
    log.warn(`통합 보고서 실행 중 → ${trigger} 중복 방지`);
    return null;
  }
  const startedAt = deps.now().toISOString();
  running = { trigger, startedAt };
  let attempt: DailyReportAttempt;
  try {
    attempt = await execute(trigger, startedAt, deps);
  } catch (e) {
    attempt = {
      at: startedAt,
      finishedAt: deps.now().toISOString(),
      trigger,
      ok: false,
      runId: null,
      adopted: false,
      error: `보고서 처리 예외: ${(e as Error).message}`,
    };
  } finally {
    running = null;
  }
  recordAttempt(attempt);
  // 수집기가 방금 보관 기간이 지난 실행 폴더를 정리했을 수 있다 — price 쪽 기록도 맞춘다(실패해도 실행 결과와 무관).
  try {
    pruneReportLedgers(deps.now());
  } catch (e) {
    log.warn(`보고서 기록 정리 실패: ${(e as Error).message}`);
  }
  if (attempt.ok) log.info(`통합 보고서 완료 [${trigger}] ${attempt.runId}${attempt.adopted ? " (이어받음)" : ""}`);
  else log.warn(`통합 보고서 실패 [${trigger}]: ${attempt.error}`);
  return attempt;
}

/**
 * 예정 시각(scheduled)이 정상 결과로 커버됐는가(catch-up·누락 집계 공용 술어).
 * 마지막 시도가 성공했고 그 시도가 예정 시각 이후에 끝났으면 커버. 시도 기록이 아예 없으면(배포 직후)
 * 봇 홈의 마지막 실행으로 판정한다 — 배포하자마자 30분짜리 보충이 도는 것을 막기 위한 첫 회 대체 경로다.
 */
export function reportCoveredAt(scheduled: Date): boolean {
  const a = getReportLastAttempt();
  if (a) return a.ok && Date.parse(a.finishedAt) >= scheduled.getTime();
  const latest = readJson<{ ok?: boolean; finishedAt?: string }>(path.join(config.dailyReport.dir, "latest.json"));
  return !!latest?.ok && !!latest.finishedAt && Date.parse(latest.finishedAt) >= scheduled.getTime();
}

// ── 화면용 조회 ──────────────────────────────────────────────────────────────

interface LegacySummary {
  runId: string;
  ok: boolean;
  successCount: number;
  models: { spec: { key: string; label: string }; outcome: DailyReportModelOutcome }[];
  counts: DailyReportRunSummary["counts"];
  trigger?: string;
  startedAt?: string;
  finishedAt?: string;
}

/** 실행 ID(UTC 시각) → ISO. */
function runIdTime(runId: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(runId);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : "";
}

function summaryOf(runId: string, delivery: DeliveryLedger): DailyReportRunSummary | null {
  const dir = path.join(runsDir(), runId);
  const r = readJson<DailyReportJson>(path.join(dir, "report.json"));
  const delivered = sentOf(delivery[runId]);
  const mails = mailsOf(delivery[runId]);
  const deliveryFailures = failuresOf(delivery[runId]);
  if (r) {
    return {
      runId,
      trigger: r.trigger,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      ok: r.ok,
      successCount: r.successCount,
      modelCount: r.modelCount,
      models: r.models.map((m) => ({ key: m.key, label: m.label, outcome: m.outcome })),
      counts: r.counts,
      highlights: r.highlights.slice(0, 3),
      delivered,
      mails,
      deliveryFailures,
    };
  }
  // report.json 이 생기기 전(2026-11-22 이전 배포본) 실행은 summary.json 으로 목록만 보여 준다.
  const s = readJson<LegacySummary>(path.join(dir, "summary.json"));
  if (!s) return null;
  return {
    runId,
    trigger: s.trigger ?? "cli",
    startedAt: s.startedAt ?? runIdTime(runId),
    finishedAt: s.finishedAt ?? runIdTime(runId),
    ok: s.ok,
    successCount: s.successCount,
    modelCount: s.models.length,
    models: s.models.map((m) => ({ key: m.spec.key, label: m.spec.label, outcome: m.outcome })),
    counts: s.counts,
    highlights: [],
    delivered,
    mails,
    deliveryFailures,
  };
}

export function listReportRuns(limit = 40): DailyReportRunSummary[] {
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(runsDir()).filter(isValidRunId).sort().reverse();
  } catch {
    return [];
  }
  const delivery = readDelivery();
  const out: DailyReportRunSummary[] = [];
  for (const id of ids) {
    if (out.length >= limit) break;
    const s = summaryOf(id, delivery);
    if (s) out.push(s);
  }
  return out;
}

export function getReportOverview(limit = 40): DailyReportListResponse {
  const build = readJson<{ commit?: string; builtAt?: string }>(path.join(path.dirname(config.dailyReport.collector), "BUILD.json"));
  return {
    runs: listReportRuns(limit),
    running: running ? { trigger: running.trigger, startedAt: running.startedAt } : null,
    lastAttempt: getReportLastAttempt(),
    channels: reportChannels(),
    collector: {
      available: fs.existsSync(config.dailyReport.collector),
      commit: build?.commit ?? null,
      builtAt: build?.builtAt ?? null,
    },
    retentionDays: getTabSettings().report.retentionDays,
  };
}

type MovesLedger = Record<string, Record<string, { kind: "news" | "youtube"; toKey: string; at: string }>>;

function readMoves(): MovesLedger {
  return readJson<MovesLedger>(MOVES_PATH) ?? {};
}

/** 종류별 카테고리 key → 표시 라벨(이모지 포함, 보고서 표기와 같은 형식) + 원래 이름. */
function categoryDefs(kind: "news" | "youtube"): Map<string, { label: string; name: string }> {
  const defs = kind === "news" ? loadNewsCategories() : loadYoutubeCategories();
  return new Map(defs.map((d) => [d.key, { label: `${d.emoji} ${d.label}`.trim(), name: d.label }]));
}

/** 항목 키(예전 실행은 같은 규칙으로 만든다). */
function keyOf(e: DailyReportJson["news"][number]["items"][number]): string {
  return e.key ?? reportEntryKey(e.kind, e.url, e.title, e.videoId);
}

/**
 * 화면용 실행 보기: report.json 위에 ① 사용자 카테고리 이동 오버레이 ② 항목 상태(본영상·제외 영상·차단 채널·
 * 추천 채널·뉴스 제외 사이트)를 얹는다. 보고서 파일 자체는 고치지 않는다(봇 홈 산출물은 불변).
 */
export function buildRunView(report: DailyReportJson, moves: MovesLedger[string] = {}): DailyReportRunView {
  const watched = new Set(activeWatched().map((w) => w.videoId));
  const isDismissed = buildDismissMatcher();
  const isBlocked = buildBlockMatcher();
  const isExcluded = buildDomainMatcher();
  const ytDefs = loadYoutubeCategories();
  const recommendedOf = new Map(ytDefs.map((d) => [d.key, d.recommendedChannels ?? []]));
  const view = (kind: "news" | "youtube", sections: DailyReportSection[]) => {
    const defs = categoryDefs(kind);
    const order = [...defs.keys()];
    const out = new Map<string, { key: string; label: string; items: DailyReportEntryView[] }>();
    const ensure = (key: string, label: string) => {
      if (!out.has(key)) out.set(key, { key, label: defs.get(key)?.label ?? label, items: [] });
      return out.get(key)!;
    };
    for (const s of sections) ensure(s.key, s.label);
    for (const s of sections) {
      for (const e of s.items) {
        const key = keyOf(e);
        const mv = moves[key];
        const to = mv && mv.kind === kind && defs.has(mv.toKey) ? mv.toKey : null;
        const catKey = to ?? s.key;
        const videoId = kind === "youtube" ? (e.videoId ?? (key.startsWith("yt:") ? key.slice(3) : null)) : null;
        const state: DailyReportEntryView["state"] =
          kind === "youtube"
            ? {
                watched: !!videoId && watched.has(videoId),
                dismissed: isDismissed(videoId),
                blocked: isBlocked(e.source, e.channelHandle ?? null, catKey),
                recommended: isRecommendedChannel(recommendedOf.get(catKey) ?? [], e.source, e.channelHandle ?? null),
              }
            : { excluded: isExcluded(e.url, e.sourceDomain) };
        ensure(catKey, catKey).items.push({
          ...e,
          key,
          videoId,
          categoryKey: catKey,
          categoryLabel: defs.get(catKey)?.label ?? e.categoryLabel,
          movedFrom: to && to !== s.key ? s.key : undefined,
          state,
        });
      }
    }
    // 정의 순서대로, 빈 칸은 뺀다(옮겨서 비게 된 카테고리 포함).
    return [...out.values()]
      .filter((x) => x.items.length)
      .sort((a, b) => (order.indexOf(a.key) + 1 || 99) - (order.indexOf(b.key) + 1 || 99));
  };
  return { ...report, news: view("news", report.news), youtube: view("youtube", report.youtube) };
}

/** 실행 1건 상세. report.json 이 없는 옛 실행은 report.md 원문만. */
export function getReportRun(
  runId: string
): {
  report: DailyReportRunView | null;
  markdown: string | null;
  delivered: Partial<Record<ReportChannel, string>>;
  mails?: DailyReportMailState[];
  deliveryFailures?: DailyReportDeliveryFailures;
} | null {
  if (!isValidRunId(runId)) return null;
  const dir = path.join(runsDir(), runId);
  if (!fs.existsSync(dir)) return null;
  const report = readRunReport(runId);
  let markdown: string | null = null;
  if (!report) {
    try {
      markdown = fs.readFileSync(path.join(dir, "report.md"), "utf8");
    } catch {
      markdown = null;
    }
  }
  // 둘 다 없으면 보여 줄 것이 없는 실행이다(보관 기간 정리 도중이거나 깨진 폴더) — 없는 실행과 같이 다룬다(404).
  if (!report && markdown === null) return null;
  const rec = readDelivery()[runId];
  return {
    report: report ? buildRunView(report, readMoves()[runId]) : null,
    markdown,
    delivered: sentOf(rec),
    mails: mailsOf(rec),
    deliveryFailures: failuresOf(rec),
  };
}

/**
 * 보고서 항목을 다른 카테고리로 옮긴다: ① 화면 오버레이(이 실행의 이 항목) ② 학습 기록 — 유튜브는 기존
 * youtube-reclass.json, 뉴스는 news-reclass.json(제목+출처) — 다음 실행의 세 모델 프롬프트·편집 단계·통합 단계가 참고한다.
 * 잘못된 실행·항목·카테고리면 사유 문자열을 던진다.
 */
export function moveReportEntry(runId: string, key: string, toKey: string, now = new Date()): DailyReportRunView {
  if (!isValidRunId(runId)) throw new Error("실행 ID 형식이 올바르지 않습니다.");
  const report = readRunReport(runId);
  if (!report) throw new Error("이 실행에는 구조화 보고서(report.json)가 없습니다.");
  const ledger = readMoves();
  const current = buildRunView(report, ledger[runId]);
  const all = [...current.news, ...current.youtube].flatMap((s) => s.items);
  const entry = all.find((e) => e.key === key);
  if (!entry) throw new Error("옮길 항목을 이 보고서에서 찾지 못했습니다.");
  const defs = categoryDefs(entry.kind);
  const to = defs.get(toKey);
  if (!to) throw new Error("옮길 카테고리를 찾지 못했습니다.");
  if (toKey === entry.categoryKey) return current;
  const from = defs.get(entry.categoryKey);
  const record = {
    title: entry.title,
    channel: entry.source,
    fromKey: entry.categoryKey,
    fromLabel: from?.name ?? entry.categoryKey,
    toKey,
    toLabel: to.name,
    movedAt: now.toISOString(),
  };
  if (entry.kind === "youtube") addReclass(record);
  else addNewsReclass(record);
  ledger[runId] = { ...ledger[runId], [key]: { kind: entry.kind, toKey, at: now.toISOString() } };
  // 오래된 실행의 오버레이는 최근 200개 실행만 남긴다.
  const keep = Object.keys(ledger).sort().slice(-DELIVERY_KEEP);
  writeJsonAtomic(MOVES_PATH, Object.fromEntries(keep.map((k) => [k, ledger[k]])));
  log.info(`보고서 항목 이동 [${runId}] ${entry.kind} "${entry.title.slice(0, 60)}" ${record.fromLabel} → ${record.toLabel}`);
  return buildRunView(report, ledger[runId]);
}

/**
 * 사용자가 화면에서 누른 '보내기' — 탭 스위치와 무관하게 고른 채널로 그 실행의 보고서를 보낸다(자격은 필요).
 * 시험 발송도 이 경로다. 메일은 두 통 가운데 못 보낸 것이 남아 있으면 그것만, 다 보낸 회차면 두 통을 다시 보낸다.
 */
export async function sendReportRun(
  runId: string,
  channels: ReportChannel[],
  deliver: (r: DailyReportJson, only: ReportChannel[], journal: MailJournal) => Promise<DeliveryResult> = (r, only, journal) =>
    deliverReport(r, { only }, journal)
): Promise<DeliveryResult | null> {
  if (!isValidRunId(runId)) return null;
  const report = readRunReport(runId);
  if (!report) return null;
  const d = await deliver(report, channels, mailJournal(runId));
  noteDelivered(runId, d);
  return d;
}

/** 테스트 전용 — 메모리 캐시 초기화. */
export function __resetReportServiceForTest(): void {
  attemptMemo = undefined;
  running = null;
}
