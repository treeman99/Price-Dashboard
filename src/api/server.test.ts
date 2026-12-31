/**
 * 대시보드 서버가 이 맥(127.0.0.1)에서만 듣는지 확인한다.
 * 로그인이 없어서, 모든 주소로 열리면 같은 네트워크의 기기가 보유 종목을 보고 설정을 바꿀 수 있다.
 *
 * ★ config 가 import 시점에 PORT·DB_PATH 를 읽으므로 먼저 갈아끼운다(빈 포트, 임시 data).
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "server-test-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
process.env.PORT = "0";

const { startServer } = await import("./server.ts");
const server = startServer();

before(async () => {
  if (!server.listening) await once(server, "listening");
});

after(() => {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const address = () => server.address() as net.AddressInfo;

test("127.0.0.1 에서만 듣고 응답한다", async () => {
  assert.equal(address().address, "127.0.0.1");
  const res = await fetch(`http://127.0.0.1:${address().port}/api/schedule`);
  assert.equal(res.status, 200);
  await res.arrayBuffer();
});

test("이 컴퓨터의 네트워크 주소로는 연결되지 않는다", async (t) => {
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((i) => i && !i.internal && i.family === "IPv4")?.address;
  if (!lan) return t.skip("네트워크 주소 없음");
  const result = await new Promise<string>((resolve) => {
    const s = net.connect({ host: lan, port: address().port, timeout: 3000 });
    s.on("connect", () => (s.destroy(), resolve("connected")));
    s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
    s.on("timeout", () => (s.destroy(), resolve("timeout")));
  });
  assert.equal(result, "ECONNREFUSED");
});
