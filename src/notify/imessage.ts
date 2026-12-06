import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../config.ts";
import { log } from "../util/log.ts";

const execFileP = promisify(execFile);

/**
 * iMessage(본인에게 1:1) 발송 — macOS Messages.app 을 osascript 로 제어한다.
 *
 * 설계 노트:
 * - 최신 macOS 권장 문법: `1st account whose service type = iMessage` + `participant` + `send`.
 *   1:1 발송은 최신 macOS(26 포함)에서도 동작한다(그룹챗·SMS 지정은 불안정 → 지원 안 함).
 * - 수신자·본문은 **문자열 보간 없이** osascript 의 `on run argv` 인자로 전달한다
 *   (따옴표·특수문자로 인한 AppleScript 인젝션/깨짐 방지).
 * - 자동화(TCC) 권한: 백그라운드 launchd 프로세스가 Messages 를 제어하려면 최초 1회 승인이 필요하다.
 *   미승인 시 osascript 가 -1743(Not authorized) 로 바로 실패한다 — 재시도·앱 재시작으로 우회하지 않고 권한 안내로 끝낸다.
 * - **메시지 앱 멈춤(2026-12-03~05 실측)**: Messages 프로세스가 무응답 상태로 남아 있으면 Apple Event 에 답하지 않아
 *   osascript 가 20초 제한에 걸려 죽는다(stderr 없음). 이 상태는 앱이 다시 시작될 때까지 이어져 그사이 회차의 문자가
 *   모두 실패했다. 그래서 시간 초과가 나면 ① 짧은 응답 확인(`get name`, 10초)을 한 번 하고 ② 그것도 답이 없으면
 *   멈춘 메시지 앱만 종료(SIGTERM → 안 끝나면 SIGKILL)한 뒤 ③ 한 번만 다시 보낸다(osascript 가 앱을 새로 띄운다,
 *   첫 실행 시간을 감안해 60초). 응답 확인이 되면(느렸을 뿐) 앱은 건드리지 않고 다시 보내기만 한다.
 * - 오류 문구에는 스크립트 원문·문자 본문·수신자를 싣지 않는다(예전에는 execFile 의 message 가 통째로 로그에 남았다).
 */

const SEND_TEXT_SCRIPT = `on run {targetBuddy, messageText}
  tell application "Messages"
    set targetService to 1st account whose service type = iMessage
    set theBuddy to participant targetBuddy of targetService
    send messageText to theBuddy
  end tell
end run`;

/** 메시지 앱이 Apple Event 에 답하는지만 본다(보내는 것 없음). 앱이 꺼져 있으면 띄운다. */
const PROBE_SCRIPT = `tell application "Messages" to get name`;

/** 첫 발송 제한(예전과 같은 20초). */
export const SEND_TIMEOUT_MS = 20_000;
/** 시간 초과 뒤 응답 확인 제한. */
export const PROBE_TIMEOUT_MS = 10_000;
/** 재발송 제한 — 앱을 새로 띄우는 시간까지 감안한다. */
export const RETRY_TIMEOUT_MS = 60_000;
/** SIGTERM 뒤 종료를 기다리는 시간, 그다음 SIGKILL 뒤 기다리는 시간. */
const TERM_WAIT_MS = 5_000;
const KILL_WAIT_MS = 2_000;
const POLL_MS = 250;

/**
 * 실패 종류 — timeout: 메시지 앱 무응답(시간 초과), permission: 자동화 권한 없음(-1743),
 * script: 그 밖의 AppleScript/osascript 오류, input: 입력·환경 문제(수신자·본문·플랫폼).
 */
export type IMessageErrorKind = "timeout" | "permission" | "script" | "input";

export class IMessageError extends Error {
  constructor(
    message: string,
    readonly kind: IMessageErrorKind = "script"
  ) {
    super(message);
    this.name = "IMessageError";
  }
}

/** osascript 실행·메시지 앱 프로세스 제어. 테스트는 모의 호스트로 바꾼다(실제 발송·앱 종료 금지). */
export interface MessagesHost {
  /** `osascript -e <script> ...args` 실행. 실패하면 execFile 오류(killed·signal·code·stderr)를 그대로 던진다. */
  osascript(script: string, args: string[], timeoutMs: number): Promise<void>;
  /** 이 사용자 세션에서 실행 중인 메시지 앱(Messages.app 본체) PID. 없으면 빈 배열. */
  messagesPids(): Promise<number[]>;
  /** 신호를 보낸다. 프로세스가 이미 없으면 false. */
  signal(pid: number, sig: "SIGTERM" | "SIGKILL"): boolean;
  alive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
}

/** Messages.app 본체만 고른다(같은 앱 번들의 'Messages Assistant Extension' 등 보조 프로세스는 제외). */
const MESSAGES_APP_PATTERN = "/Messages\\.app/Contents/MacOS/Messages( |$)";

const REAL_HOST: MessagesHost = {
  async osascript(script, args, timeoutMs) {
    await execFileP("osascript", ["-e", script, ...args], { timeout: timeoutMs });
  },
  async messagesPids() {
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    const args = [...(uid === null ? [] : ["-U", String(uid)]), "-f", MESSAGES_APP_PATTERN];
    try {
      const { stdout } = await execFileP("pgrep", args, { timeout: 5_000 });
      return stdout
        .split(/\s+/)
        .map((s) => Number(s))
        .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
    } catch {
      return []; // pgrep 은 찾은 게 없으면 1 로 끝난다.
    }
  },
  signal(pid, sig) {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  },
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

let host: MessagesHost = REAL_HOST;

/** 테스트 전용 — 메시지 앱 호스트를 바꾼다(null 이면 원복). 운영 코드에서 부르지 말 것. */
export function __setMessagesHostForTest(h: MessagesHost | null): void {
  host = h ?? REAL_HOST;
}

/**
 * 테스트 전용 발송기. 지정되면 osascript 대신 이걸 부른다(입력 검증은 그대로 거친다).
 * 탭 알림 게이트를 발송 함수 단위로 검증하려면 '전역 켜짐' 상태를 만들어야 하는데, 그때 게이트가
 * 틀리면 실제 Messages.app 으로 문자가 나간다 — 그 사고를 구조적으로 막는 주입점이다.
 */
let transportForTest: ((recipient: string, body: string) => Promise<void>) | null = null;

/** 테스트 전용 — 발송기를 갈아끼운다(null 이면 원복). 운영 코드에서 부르지 말 것. */
export function __setIMessageTransportForTest(
  fn: ((recipient: string, body: string) => Promise<void>) | null
): void {
  transportForTest = fn;
}

/** iMessage 설정 완료 여부(스위치 ON + 수신자 지정). */
export function isIMessageConfigured(): boolean {
  return config.notify.imessage && !!config.notify.imessageTo;
}

interface Failure {
  kind: Exclude<IMessageErrorKind, "input">;
  /** 사람이 읽는 원인(스크립트·본문·수신자 없음). */
  text: string;
  /** 앱을 건드리지 않고 한 번 더 보내 볼 만한가(시간 초과·앱 연결 끊김). */
  retryable: boolean;
}

/** execFile 오류 → 원인. execFile 의 message 는 명령 전체(본문 포함)라 쓰지 않는다. */
function classify(e: unknown, timeoutMs: number): Failure {
  const err = (e ?? {}) as { killed?: boolean; signal?: string | null; code?: number | string | null; stderr?: string };
  const stderr = String(err.stderr ?? "").trim();
  if (err.killed || (err.signal && !stderr)) {
    return { kind: "timeout", text: `메시지 앱이 ${Math.round(timeoutMs / 1000)}초 안에 응답하지 않았습니다`, retryable: true };
  }
  if (/-1743\b/.test(stderr)) {
    return {
      kind: "permission",
      text:
        "자동화 권한이 없습니다(-1743) — 시스템 설정 > 개인정보 보호 및 보안 > 자동화에서 price 서비스(node)의 '메시지' 항목을 켜 주세요",
      retryable: false,
    };
  }
  const last = stderr.split("\n").filter(Boolean).at(-1)?.replace(/^\d+:\d+:\s*/, "").slice(0, 300) ?? "";
  if (/\((-1712)\)/.test(stderr)) {
    return { kind: "timeout", text: `메시지 앱 응답 시간 초과(-1712): ${last}`, retryable: true };
  }
  // -600 앱이 실행 중 아님 / -609 연결 끊김 — 앱이 막 종료되거나 다시 뜨는 중이면 난다.
  const retryable = /\((-600|-609)\)/.test(stderr);
  if (last) return { kind: "script", text: last, retryable };
  return { kind: "script", text: `osascript 비정상 종료(code=${err.code ?? "-"}, signal=${err.signal ?? "-"})`, retryable: false };
}

/** 응답 확인 — responsive: 답함, unresponsive: 시간 초과, error: 그 밖의 오류(앱은 건드리지 않는다). */
async function probe(h: MessagesHost): Promise<"responsive" | "unresponsive" | "error"> {
  try {
    await h.osascript(PROBE_SCRIPT, [], PROBE_TIMEOUT_MS);
    return "responsive";
  } catch (e) {
    return classify(e, PROBE_TIMEOUT_MS).kind === "timeout" ? "unresponsive" : "error";
  }
}

async function waitExit(h: MessagesHost, pids: number[], ms: number): Promise<number[]> {
  let left = pids.filter((p) => h.alive(p));
  for (let waited = 0; left.length && waited < ms; waited += POLL_MS) {
    await h.sleep(POLL_MS);
    left = left.filter((p) => h.alive(p));
  }
  return left;
}

/** 응답 없는 메시지 앱을 끝낸다. 끝낸(시도한) PID 를 돌려준다 — 없으면 빈 배열. */
async function restartMessages(h: MessagesHost): Promise<number[]> {
  const pids = await h.messagesPids();
  if (!pids.length) return [];
  for (const p of pids) h.signal(p, "SIGTERM");
  let left = await waitExit(h, pids, TERM_WAIT_MS);
  if (left.length) {
    for (const p of left) h.signal(p, "SIGKILL");
    left = await waitExit(h, left, KILL_WAIT_MS);
  }
  log.warn(
    `메시지 앱이 ${PROBE_TIMEOUT_MS / 1000}초 응답 확인에도 답하지 않아 종료했습니다(PID ${pids.join(", ")}${
      left.length ? ` — 아직 남음: ${left.join(", ")}` : ""
    }) — 다시 열어 재발송합니다`
  );
  await h.sleep(1_000); // Launch Services 가 끝난 앱을 정리할 틈.
  return pids;
}

async function sendOnce(h: MessagesHost, recipient: string, body: string, timeoutMs: number): Promise<void> {
  await h.osascript(SEND_TEXT_SCRIPT, [recipient, body], timeoutMs);
}

async function deliverViaMessages(h: MessagesHost, recipient: string, body: string): Promise<void> {
  try {
    await sendOnce(h, recipient, body, SEND_TIMEOUT_MS);
    log.info(`iMessage 발송 완료 → ${recipient}`);
    return;
  } catch (e) {
    const first = classify(e, SEND_TIMEOUT_MS);
    if (!first.retryable) throw new IMessageError(`iMessage 발송 실패: ${first.text}`, first.kind);
    log.warn(`iMessage 발송 1차 실패 — ${first.text}. 메시지 앱 상태를 확인하고 한 번 더 보냅니다`);

    let restarted: number[] = [];
    if (first.kind === "timeout") {
      const state = await probe(h);
      if (state === "unresponsive") restarted = await restartMessages(h);
    }
    const how = restarted.length ? "응답 없는 메시지 앱을 다시 시작한 뒤 재발송" : "재발송";
    try {
      await sendOnce(h, recipient, body, RETRY_TIMEOUT_MS);
      log.info(`iMessage 발송 완료 → ${recipient} (${how})`);
    } catch (e2) {
      const second = classify(e2, RETRY_TIMEOUT_MS);
      throw new IMessageError(`iMessage 발송 실패: ${first.text} — ${how}했지만 실패: ${second.text}`, second.kind);
    }
  }
}

/** 메시지 앱 제어는 한 번에 하나만(동시 발송이 서로의 앱 재시작에 걸리지 않게). */
let queue: Promise<unknown> = Promise.resolve();

/**
 * 본인 iMessage 로 텍스트 발송. 성공 시 resolve, 실패 시 IMessageError(원인 포함) reject.
 * 메시지 앱이 멈춰 시간 초과가 나면 앱 상태를 확인해 한 번 복구·재발송한다(위 설계 노트).
 * @param text 보낼 본문(빈 문자열 금지)
 * @param to   수신자(전화번호 E.164 예: +8210… 또는 Apple ID 이메일). 미지정 시 config 값 사용.
 */
export async function sendIMessage(text: string, to?: string): Promise<void> {
  const recipient = (to ?? config.notify.imessageTo).trim();
  const body = (text ?? "").trim();
  if (!recipient) throw new IMessageError("수신자(imessageTo)가 지정되지 않았습니다.", "input");
  if (!body) throw new IMessageError("발송할 본문이 비어 있습니다.", "input");
  if (transportForTest) return transportForTest(recipient, body);
  if (process.platform !== "darwin")
    throw new IMessageError("iMessage 발송은 macOS(darwin)에서만 가능합니다.", "input");

  const h = host;
  const run = queue.then(
    () => deliverViaMessages(h, recipient, body),
    () => deliverViaMessages(h, recipient, body)
  );
  queue = run.catch(() => undefined);
  return run;
}
