import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { randomUUID } from "node:crypto";

test("HTTP: so o token identifica o servidor e a identificacao antiga nao devolve credenciais", { timeout: 30000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "central-token-"));
  const child = spawn(process.execPath, ["src/server.js"], {
    env: { ...process.env, PORT: "0", CENTRAL_DATA_DIR: dataDir, DATABASE_URL: "", CENTRAL_ADMIN_EMAIL: "test@local.test", CENTRAL_ADMIN_PASSWORD: randomUUID() },
    stdio: ["ignore", "pipe", "ignore"]
  });
  try {
    const base = await new Promise((resolve, reject) => {
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const match = output.match(/http:\/\/localhost:(\d+)/);
        if (match) resolve(`http://127.0.0.1:${match[1]}`);
      });
      child.once("exit", (code) => reject(new Error(`server exited ${code}`)));
    });
    const saved = [process.env.CENTRAL_DATA_DIR, process.env.DATABASE_URL];
    process.env.CENTRAL_DATA_DIR = dataDir;
    delete process.env.DATABASE_URL;
    const storage = await import(`./storage.js?token-http=${randomUUID()}`);
    ["CENTRAL_DATA_DIR", "DATABASE_URL"].forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index];
    });
    await storage.runDbMutation("seed", async () => {
      const db = await storage.readDb();
      db.resellers.push({ id: "r1", name: "Revenda" });
      db.clients.push({ id: "c1", resellerId: "r1", name: "Loja", document: "", key: "loja", status: "active" });
      db.pairingTokens.push({ id: "p1", clientId: "c1", token: "PAREAR-1", status: "active" });
      await storage.writeDb(db);
    });
    const post = async (path, body, token) => {
      const response = await fetch(`${base}/api/tronsoftos/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { "x-installation-token": token } : {}) },
        body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    };
    const state = async () => JSON.parse(await readFile(join(dataDir, "central-db.json"), "utf8"));

    const paired = await post("pair", { pairingToken: "PAREAR-1", installationId: "srv-1" });
    assert.equal(paired.status, 200);
    const token = paired.body.installationToken;

    // Como o TronSystem envia: token no cabecalho, sem codigo no corpo.
    assert.equal((await post("heartbeat", { status: "online" }, token)).status, 200);
    assert.equal((await post("alerts", { title: "Disco", code: "D", severity: "warning" }, token)).status, 201);

    for (const wrong of [undefined, "token-errado"]) {
      assert.equal((await post("heartbeat", { installationId: "srv-1", status: "offline" }, wrong)).status, 401);
      assert.equal((await post("alerts", { installationId: "srv-1", title: "Falso" }, wrong)).status, 401);
    }
    const unknown = await post("heartbeat", { installationId: "nao-existe" });
    assert.equal(unknown.status, 401);
    assert.doesNotMatch(unknown.body.error, /\*\*\*/);

    const identify = await post("identify", { installationId: "srv-1", reseller: { name: "Revenda" }, customer: { name: "Loja" } });
    assert.equal(identify.status, 410);
    assert.doesNotMatch(identify.body.error, /\*\*\*/);
    assert.ok(!JSON.stringify(identify.body).includes(token));

    let db = await state();
    assert.equal(db.installations[0].status, "online");
    assert.deepEqual(db.alerts.map((alert) => alert.title), ["Disco"]);
    assert.equal(db.clients.length, 1);
    assert.ok(db.installations[0].tokenRejectedAt);
    assert.equal(db.auditLogs.filter((item) => item.action === "installation.token_rejected").length, 1);

    // O servidor verdadeiro continua enviando, e vincular de novo limpa o aviso.
    assert.equal((await post("heartbeat", { status: "online" }, token)).status, 200);
    assert.equal((await post("pair", { pairingToken: "PAREAR-1", installationId: "srv-1" })).body.installationToken, token);
    db = await state();
    assert.equal(db.installations[0].tokenRejectedAt, undefined);
  } finally {
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    await rm(dataDir, { recursive: true, force: true });
  }
});
