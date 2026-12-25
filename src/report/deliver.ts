/**
 * 세 모델 통합 보고서 — 메일·문자 발송(price 서버 전용, 수집기 번들에는 들어가지 않는다).
 *
 * - 메일 = 보고서 전문(HTML), 뉴스와 유튜브 두 통. 문자 = 핵심 요약 + 모델별 상태 + 대시보드 링크. 본문은 email.ts.
 * - 켜기/끄기: 대시보드 '보고서' 탭 스위치(report.notifyEmail / report.notifyImessage, 기본 꺼짐) AND .env 전역
 *   스위치(NOTIFY_EMAIL / NOTIFY_IMESSAGE)·자격. 증시·팝업/전시·스킬·펄스·가동 중단 알림은 보내지 않는다.
 * - 실제 발송기(sendMail·sendIMessage)는 주입할 수 있다 — 테스트는 모의 발송기만 쓴다(실제 메시지 금지).
 */
import { config } from "../config.ts";
import { log } from "../util/log.ts";
import { getTabSettings } from "../settings/tab-settings.ts";
import { getGoogleAuthStatus } from "../notify/google-auth.ts";
import { sendMail } from "../notify/mailer.ts";
import { IMessageError, sendIMessage, type RestartPolicy } from "../notify/imessage.ts";
import { buildReportMail, buildReportSmsText, MAIL_MAX_BYTES, reportMailKinds, type ReportMail } from "./email.ts";
import {
  DAILY_REPORT_MAIL_LABEL,
  type DailyReportChannelState,
  type DailyReportJson,
  type DailyReportMailKind,
} from "../../shared/report.ts";

export type ReportChannel = "email" | "imessage";

/** 보고서 탭 스위치 + 전역 자격으로 본 채널 상태. 비밀값·주소는 싣지 않는다. */
export function reportChannels(): Record<ReportChannel, DailyReportChannelState> {
  const s = getTabSettings().report;
  const auth = getGoogleAuthStatus();
  const emailProblem = !config.notify.email
    ? ".env 의 NOTIFY_EMAIL 이 꺼져 있습니다."
    : !config.notify.gmailAddress
      ? ".env 의 GMAIL_ADDRESS 가 비어 있습니다."
      : !auth.configured
        ? ".env 의 GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET 이 비어 있습니다."
        : auth.needsReauth
          ? "Google 계정 재연결이 필요합니다."
          : !auth.connected
            ? "Google 계정이 연결되지 않았습니다."
            : null;
  const imessageProblem = !config.notify.imessage
    ? ".env 의 NOTIFY_IMESSAGE 가 꺼져 있습니다."
    : !config.notify.imessageTo
      ? ".env 의 IMESSAGE_TO 가 비어 있습니다."
      : process.platform !== "darwin"
        ? "iMessage 는 macOS 에서만 보낼 수 있습니다."
        : null;
  return {
    email: { enabled: s.notifyEmail, ready: emailProblem === null, problem: emailProblem },
    imessage: { enabled: s.notifyImessage, ready: imessageProblem === null, problem: imessageProblem },
  };
}

/**
 * 정시 보고서 문자가 '다시 보내 볼 만한' 오류(메시지 앱 시간 초과 등)로 실패했을 때 자동 재시도 간격(분, 앞 시도로부터).
 * 2026-12-08: 같은 회차 안의 즉시 복구까지 실패하면 보고서 실행을 붙잡지 않고 백그라운드에서 이 간격으로 다시 보낸다.
 * 2026-12-25: 정시 메일 두 통 가운데 실패한 것도 같은 간격으로 다시 보낸다.
 */
export const SMS_RETRY_DELAYS_MIN = [5, 15] as const;

/** 자동 재시도 시각 안내 — "5분·20분 뒤". */
export function smsRetryScheduleText(delays: readonly number[] = SMS_RETRY_DELAYS_MIN): string {
  let acc = 0;
  return `${delays.map((d) => `${(acc += d)}분`).join("·")} 뒤`;
}

export interface DeliverySenders {
  mail(opts: { subject: string; html: string }): Promise<boolean>;
  /** 실패는 IMessageError(retryable 포함)로 던진다. */
  imessage(text: string, opts?: { restart?: RestartPolicy }): Promise<void>;
}

const REAL_SENDERS: DeliverySenders = {
  mail: (o) => sendMail(o),
  imessage: (t, o) => sendIMessage(t, undefined, o),
};

let senders: DeliverySenders = REAL_SENDERS;

/** 테스트 전용 — 발송기를 모의 발송기로 바꾼다(null 이면 원복). 실제 메시지를 보내지 않게 하는 주입점. */
export function __setReportSendersForTest(s: DeliverySenders | null): void {
  senders = s ?? REAL_SENDERS;
}

export interface DeliveryResult {
  /** 보낸 채널 → 보낸 시각(ISO). 메일은 보내야 할 것을 모두 보냈을 때만(한 통만 보냈으면 failed 에 나머지). */
  sent: Partial<Record<ReportChannel, string>>;
  /** 건너뛴 채널 → 사유. */
  skipped: Partial<Record<ReportChannel, string>>;
  /** 보내려다 실패한 채널 → 사유(사람이 읽는 문구, 본문·주소 없음). 발송 기록에 남겨 보고서 탭에 보여 준다. */
  failed: Partial<Record<ReportChannel, string>>;
  errors: string[];
  /** 문자가 '다시 보내 볼 만한' 오류(시간 초과·앱 연결 끊김)로 실패했으면 true — 자동 재시도 대상. */
  smsRetryable?: boolean;
}

export interface DeliverOptions {
  /** 지정하면 그 채널만, 탭 스위치와 무관하게 보낸다(사용자가 화면에서 직접 누른 '보내기'·자동 재시도). */
  only?: ReportChannel[];
  /** 문자가 다시 보내 볼 만한 오류로 실패하면 호출자가 몇 분 뒤 자동 재시도한다 — 같은 회차 메일 안내에 싣는다. */
  smsAutoRetry?: boolean;
  /** 문자 시간 초과 때 메시지 앱 재시작 기준(자동 재시도는 always). */
  smsRestart?: RestartPolicy;
}

/**
 * 메일별 발송 기록 — 이미 보낸 메일을 다시 보내지 않게 하는 장치(service.ts 가 발송 기록 파일로 구현한다).
 * 한 통을 보낼 때마다 바로 적으므로, 두 메일 사이에 서비스가 꺼져도 남은 것만 이어 보낼 수 있다.
 */
export interface MailJournal {
  /** 이번에 보낼 메일을 정하고 '보내는 중'으로 잡는다. 같은 회차를 다른 발송이 보내는 중이면 null. */
  begin(kinds: DailyReportMailKind[]): DailyReportMailKind[] | null;
  sent(kind: DailyReportMailKind, at: string): void;
  end(): void;
}

/** 발송기 오류 → 사유. 발송기가 붙이는 'iMessage 발송 실패:' 머리는 뗀다. */
function failureReason(e: unknown): string {
  return ((e as Error)?.message ?? String(e)).replace(/^iMessage 발송 실패:\s*/, "").trim() || "알 수 없는 오류";
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)}KB`;

/** 메일 한 통을 보낸다. 줄였거나 그래도 상한을 넘으면 로그에 남긴다. */
async function sendReportMail(m: ReportMail, runId: string): Promise<boolean> {
  const label = DAILY_REPORT_MAIL_LABEL[m.kind];
  if (m.trim) {
    log.warn(`보고서 ${label} 메일 줄임 [${runId}] — ${m.trim.step}단계, ${kb(m.trim.fromBytes)} → ${kb(m.bytes)}, 뺀 것: ${m.trim.removed.join(", ")}`);
  }
  if (m.bytes > MAIL_MAX_BYTES) {
    log.warn(`보고서 ${label} 메일이 ${kb(m.bytes)}로 상한(${kb(MAIL_MAX_BYTES)})을 넘습니다 [${runId}] — Gmail 에서 뒷부분이 잘릴 수 있습니다`);
  }
  const ok = await senders.mail({ subject: m.subject, html: m.html });
  if (ok) log.info(`보고서 ${label} 메일 보냄 [${runId}] — ${kb(m.bytes)}`);
  return ok;
}

/**
 * 보고서를 메일·문자로 보낸다. **절대 throw 하지 않는다** — 발송 하나가 탭 갱신을 깨면 안 된다.
 * @param opts.only 지정하면 그 채널만, 탭 스위치와 무관하게 보낸다(사용자가 화면에서 직접 누른 '보내기').
 *             자격(.env·계정 연결)은 그대로 요구한다.
 * @param journal 메일별 발송 기록. 없으면 이 보고서의 메일을 모두 보낸다.
 */
export async function deliverReport(r: DailyReportJson, opts: DeliverOptions = {}, journal?: MailJournal): Promise<DeliveryResult> {
  const ch = reportChannels();
  const out: DeliveryResult = { sent: {}, skipped: {}, failed: {}, errors: [] };
  const wanted = (c: ReportChannel) => (opts.only ? opts.only.includes(c) : ch[c].enabled);
  const label = (c: ReportChannel) => (c === "email" ? "메일" : "문자");

  const sendMails = async () => {
    const kinds = journal ? journal.begin(reportMailKinds(r)) : reportMailKinds(r);
    if (!kinds) {
      out.skipped.email = "이 보고서의 메일을 이미 보내는 중입니다. 잠시 뒤 새로고침해 확인하세요.";
      return;
    }
    const failed: DailyReportMailKind[] = [];
    let lastAt = "";
    try {
      for (const kind of kinds) {
        // 한 통이 실패하거나 예외가 나도 나머지는 보낸다.
        try {
          const mail = buildReportMail(r, kind, {
            smsFailure: out.failed.imessage,
            smsRetry: opts.smsAutoRetry && out.smsRetryable ? smsRetryScheduleText() : undefined,
          });
          if (!(await sendReportMail(mail, r.runId))) {
            failed.push(kind);
            continue;
          }
          lastAt = new Date().toISOString();
          journal?.sent(kind, lastAt);
        } catch (e) {
          failed.push(kind);
          log.warn(`보고서 ${DAILY_REPORT_MAIL_LABEL[kind]} 메일 발송 예외 [${r.runId}]: ${(e as Error).message}`);
        }
      }
    } finally {
      journal?.end();
    }
    if (failed.length) {
      out.failed.email = `${failed.map((k) => DAILY_REPORT_MAIL_LABEL[k]).join("·")} 메일 발송 실패(서버 로그 참고)`;
      out.errors.push(out.failed.email);
    } else out.sent.email = lastAt;
  };

  // 문자를 먼저 보낸다 — 문자가 실패하면 같은 회차 메일에 그 사실을 실어 사용자가 알 수 있게(2026-12-03 메시지 앱 멈춤 사례).
  for (const c of ["imessage", "email"] as const) {
    if (!wanted(c)) {
      out.skipped[c] = opts.only ? "이번 발송 대상 아님" : "보고서 탭 알림 꺼짐";
      continue;
    }
    if (!ch[c].ready) {
      out.skipped[c] = ch[c].problem ?? "발송 준비 안 됨";
      log.warn(`보고서 ${label(c)} 건너뜀 [${r.runId}]: ${out.skipped[c]}`);
      continue;
    }
    try {
      if (c === "email") await sendMails();
      else {
        await senders.imessage(buildReportSmsText(r), { restart: opts.smsRestart ?? "unresponsive" });
        out.sent.imessage = new Date().toISOString();
      }
    } catch (e) {
      out.failed[c] = failureReason(e);
      if (c === "imessage" && e instanceof IMessageError && e.retryable) out.smsRetryable = true;
      const msg = `${label(c)} 발송 예외: ${(e as Error).message}`;
      out.errors.push(msg);
      log.warn(`보고서 ${msg} [${r.runId}]`);
    }
  }
  if (out.sent.email || out.sent.imessage) {
    log.info(`보고서 발송 [${r.runId}] — ${Object.keys(out.sent).join("·")}`);
  }
  return out;
}
