/**
 * 대시보드 화면(과 이 맥의 프로그램)이 보낸 요청만 받는지 확인한다.
 * 라우트마다가 아니라 서버 맨 앞에서 거르므로, 라우터가 아닌 실제 서버(startServer)로 본다.
 *
 * ★ config 가 import 시점에 PORT·DB_PATH 를 읽으므로 먼저 갈아끼운다(빈 포트, 임시 data).
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "origin-guard-test-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
process.env.PORT = "0";

const { startServer } = await import("./server.ts");
const server = startServer();
let port = 0;

before(async () => {
  if (!server.listening) await once(server, "listening");
  port = (server.address() as AddressInfo).port;
});

after(() => {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 브라우저가 붙이는 헤더를 그대로 보내려고 fetch 대신 http 를 쓴다(fetch 는 Host·Sec-* 를 못 바꾼다). */
function send(method: string, url: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: url, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: res.headers["content-type"] ?? "", body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

// 처리 코드까지 닿으면 404 가 나는 경로 — 거절(403)과 구분되고 아무 일도 일어나지 않는다.
const NOWHERE = "/api/no-such-route";
const OTHER = "https://other.example";
const fromOther = (extra = {}) => ({ origin: OTHER, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", ...extra });

test("다른 사이트가 보낸 상태 변경 요청은 어느 경로든 거절한다", async () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"])
    for (const url of [NOWHERE, "/API/no-such-route", "/anything"])
      assert.equal((await send(method, url, fromOther())).status, 403, `${method} ${url}`);
});

test("페이지를 넘기는 폼 전송과 출처를 숨긴 요청(null)도 거절한다", async () => {
  const form = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "content-type": "application/x-www-form-urlencoded" };
  assert.equal((await send("POST", NOWHERE, fromOther(form))).status, 403);
  assert.equal((await send("POST", NOWHERE, fromOther({ ...form, origin: "null" }))).status, 403);
});

test("이 맥의 다른 포트에서 연 페이지의 요청도 거절한다", async () => {
  const h = { origin: "http://localhost:3000", "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" };
  assert.equal((await send("POST", NOWHERE, h)).status, 403);
});

test("Sec-Fetch-Site 가 없는 브라우저는 Origin 으로 가른다", async () => {
  assert.equal((await send("POST", NOWHERE, { origin: OTHER })).status, 403);
  assert.equal((await send("POST", NOWHERE, { origin: "null" })).status, 403);
  assert.equal((await send("POST", NOWHERE, { origin: `http://localhost:${port + 1}` })).status, 403);
  assert.equal((await send("POST", NOWHERE, { origin: `http://localhost:${port}` })).status, 404);
});

test("거절한 요청은 저장까지 가지 않는다", async () => {
  const h = { "content-type": "application/json" };
  const body = JSON.stringify({ domain: "planted.example" });
  assert.equal((await send("POST", "/api/news/excluded-domains", { ...fromOther(), ...h }, body)).status, 403);
  assert.equal((await send("GET", "/api/news/excluded-domains")).body, "[]");
});

test("다른 사이트의 조회·이미지·iframe 요청을 거절한다", async () => {
  const get = { "sec-fetch-site": "cross-site" };
  assert.equal((await send("GET", "/api/health", { ...get, "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" })).status, 403);
  assert.equal((await send("GET", "/api/health", { ...get, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })).status, 403);
  assert.equal((await send("GET", "/", { ...get, "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" })).status, 403);
  assert.equal((await send("OPTIONS", "/api/model", { ...get, origin: OTHER, "sec-fetch-mode": "cors", "access-control-request-method": "PUT" })).status, 403);
});

test("다른 이름으로 이 서버에 닿은 요청은 읽기도 거절한다(DNS rebinding)", async () => {
  for (const host of [`rebind.example:${port}`, `mac.local:${port}`, `localhost.example:${port}`, `127.0.0.1.example:${port}`, `[::1]:${port}`]) {
    for (const url of ["/", "/api/health"]) assert.equal((await send("GET", url, { host })).status, 403, `${host}${url}`);
    assert.equal((await send("POST", NOWHERE, { host, origin: `http://${host}`, "sec-fetch-site": "same-origin" })).status, 403, host);
  }
});

test("거절 이유를 화면과 API 에서 읽을 수 있게 알려 준다", async () => {
  const api = await send("POST", NOWHERE, fromOther());
  assert.match(JSON.parse(api.body).error, /다른 사이트/);
  const page = await send("GET", "/", { host: `mac.local:${port}` });
  assert.match(page.type, /text\/plain/);
  assert.match(page.body, /http:\/\/localhost:/);
});

test("대시보드 화면이 보낸 요청은 두 주소에서 모두 통과한다", async () => {
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) {
    const h = { host, origin: `http://${host}`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" };
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal((await send(method, NOWHERE, h)).status, 404, `${method} ${host}`);
    assert.equal((await send("GET", "/api/health", { host, "sec-fetch-site": "same-origin" })).status, 200);
    assert.equal((await send("GET", "/", { host, "sec-fetch-site": "none", "sec-fetch-mode": "navigate" })).status, 200);
  }
});

test("개발 서버 프록시를 거친 요청은 통과한다(Host 는 서버, Origin 은 개발 서버)", async () => {
  const h = { origin: "http://localhost:5173", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" };
  assert.equal((await send("PUT", NOWHERE, h)).status, 404);
});

test("출처 헤더가 없는 이 맥의 프로그램(curl·스크립트)은 전과 같다", async () => {
  assert.equal((await send("GET", "/api/health")).status, 200);
  assert.equal((await send("POST", NOWHERE)).status, 404);
  // Node 의 fetch 는 Sec-Fetch-Mode 만 붙인다.
  const res = await fetch(`http://127.0.0.1:${port}${NOWHERE}`, { method: "POST" });
  assert.equal(res.status, 404);
  await res.arrayBuffer();
});

test("다른 사이트의 링크로 화면을 열고 Google 에서 돌아올 수 있다", async () => {
  const link = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  assert.equal((await send("GET", "/", link)).status, 200);
  assert.equal((await send("GET", "/api/google/callback?state=x&code=y", link)).status, 302);
});
