import type { NextFunction, Request, Response } from "express";
import { config } from "../config.ts";

/**
 * 대시보드 화면과 이 맥의 프로그램이 보낸 요청만 통과시킨다.
 *
 * 로그인이 없고 127.0.0.1 에서만 듣지만, 이 맥의 브라우저로 연 **다른 웹사이트**도 그 주소로
 * 요청을 보낼 수 있다(2026-12-31 임시 서버에서 확인: 폼 전송 하나로 Google 연결이 끊기고 수집이
 * 시작됐다). 서버 맨 앞에서 한 번에 거르므로 라우트를 새로 만들어도 따로 붙일 것이 없다.
 */

/** 대시보드를 여는 두 이름. 남의 도메인이 127.0.0.1 을 가리키게 한 요청(DNS rebinding)은 여기서 걸린다. */
const DASHBOARD_HOST = /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;
/** Express 의 라우트 경로는 대소문자를 가리지 않으므로 똑같이 본다. */
const API_PATH = /^\/api(\/|$)/i;

/** 다른 사이트에서 넘어와도 되는 것: 링크로 여는 화면과, Google 동의 뒤 돌아오는 주소. iframe 은 아니다. */
function isPageOpen(req: Request): boolean {
  return (
    req.method === "GET" &&
    req.headers["sec-fetch-mode"] === "navigate" &&
    req.headers["sec-fetch-dest"] === "document" &&
    (!API_PATH.test(req.path) || req.path === "/api/google/callback")
  );
}

/**
 * 브라우저가 붙이고 페이지 스크립트는 바꿀 수 없는 두 헤더로 가른다.
 * Sec-Fetch-Site 를 먼저 본다 — 개발 서버(vite) 프록시를 거치면 Origin 은 개발 서버 주소로 남지만
 * 이 값은 same-origin 그대로다. 둘 다 없으면 브라우저가 아니라 curl·스크립트다.
 */
function isFromDashboard(req: Request): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site) return site === "same-origin" || site === "none";
  const origin = req.headers.origin;
  return !origin || origin === `http://${req.headers.host}`;
}

export function originGuard(req: Request, res: Response, next: NextFunction): void {
  let reason: string;
  if (!DASHBOARD_HOST.test(req.headers.host ?? "")) {
    reason = `이 주소로는 대시보드를 열 수 없습니다. http://localhost:${config.port} 로 여세요.`;
  } else if (!isFromDashboard(req) && !isPageOpen(req)) {
    reason = `다른 사이트에서 보낸 요청이라 받지 않았습니다. http://localhost:${config.port} 화면에서 다시 해 주세요.`;
  } else {
    return next();
  }
  res.status(403);
  if (API_PATH.test(req.path)) res.json({ error: reason });
  else res.type("text/plain").send(reason);
}
