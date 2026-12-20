import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyClaudeFailureText, classifySdkErrorCode } from "./claude-errors.ts";

test("한도 문구를 한도로 분류한다", () => {
  for (const t of [
    // 운영 로그 실측
    "You've hit your limit · resets 9am (Asia/Seoul)",
    "You've hit your session limit · resets 1pm (Asia/Seoul)",
    // 번들 CLI(2.1.346)의 문구
    "You've hit your Opus limit · resets 3pm",
    "You've hit your weekly limit",
    "You've hit your monthly spend limit",
    "You've hit your org's monthly usage limit",
    "Claude AI usage limit reached|1763000000",
    "You're out of usage credits. Run /usage-credits to keep using",
    "Credit balance is too low",
    "Credit balance too low · Add funds",
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"…"}}',
  ])
    assert.equal(classifyClaudeFailureText(t), "limit", t);
});

test("로그인 문구를 로그인 문제로 분류한다", () => {
  for (const t of [
    // 운영 로그 실측
    "Invalid API key · Please run /login",
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}} · Please run /login',
    // 번들 CLI(2.1.346)의 문구
    "Not logged in · Please run /login",
    "OAuth token revoked · Please run /login",
    "OAuth token has expired",
    "Login expired · Please run /login",
    // limit 이라는 낱말이 있어도 로그인 문제다
    "Failed to authenticate: this login reached its time limit · Sign in again to continue",
  ])
    assert.equal(classifyClaudeFailureText(t), "auth", t);
});

test("그 밖의 실패는 분류하지 않는다(대체하지 않는다)", () => {
  for (const t of [
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', // 운영 로그 실측
    'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', // 운영 로그 실측
    "API Error: 400 ... tool_use ids must be unique",
    "Execution error",
    "Agent 응답 시간 초과(예산 900s)",
    "",
  ])
    assert.equal(classifyClaudeFailureText(t), null, t);
});

test("SDK 오류 종류 → 한도·로그인", () => {
  assert.equal(classifySdkErrorCode("rate_limit"), "limit");
  assert.equal(classifySdkErrorCode("billing_error"), "limit");
  assert.equal(classifySdkErrorCode("authentication_failed"), "auth");
  assert.equal(classifySdkErrorCode("account_on_hold"), "auth");
  for (const c of ["overloaded", "server_error", "invalid_request", "model_not_found", "max_output_tokens", "unknown", null, undefined])
    assert.equal(classifySdkErrorCode(c), null, String(c));
});
