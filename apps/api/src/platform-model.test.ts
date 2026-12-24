import assert from "node:assert/strict";
import { it } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import type { Db } from "@wechat-ai/db";
import { loadConfig } from "./config.js";
import { PlatformModel, validateEndpoint } from "./platform-model.js";

it("lists, tests, switches and restores against a local fake OpenAI endpoint", async (t) => {
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "next" }] }));
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    calls.push(`${model}:${req.headers.authorization}`);
    return res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const { db, cfg } = setup();
  cfg.llmBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
  const p = new PlatformModel(db, cfg);
  const draft = { ...p.view(), model: "next", apiKey: "different" };
  assert.deepEqual(await p.probe(draft, true), { models: ["next"] });
  assert.deepEqual(await p.probe(draft, false), { ok: true });
  assert.equal(p.view().model, "original");
  await p.save(draft);
  await p.client.chat([{ role: "user", content: "hello" }]);
  await p.reset(p.view().version);
  await p.client.chat([{ role: "user", content: "hello" }]);
  assert.deepEqual(calls, ["next:Bearer different", "next:Bearer different", "original:Bearer original-secret"]);
});

it("routes Images API to the deployment-only endpoint with its own key and returns WebP", async t => {
  const webp = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
  const calls: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.url, req.headers.authorization, JSON.parse(body)]);
    res.end(JSON.stringify({ data: [{ b64_json: webp, kind: "image" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { db, cfg, stored } = setup();
  const url = `http://127.0.0.1:${address.port}/v1`;
  const platform = new PlatformModel(db, cfg, url);
  const draft = { ...platform.view(), apiKey: "", imageModel: "muse-image-2.0", imageMode: "direct" };
  await assert.rejects(platform.save(draft), /生图密钥/);
  assert.equal(platform.videoConfig(), null);
  assert.equal(platform.view().imageNatural, true);
  await assert.rejects(platform.save({ ...draft, imageMode: "chat", video: { enabled: true } }), /独立直连/);
  await platform.save({ ...draft, imageNatural: false, imageKey: "muse-secret", video: { enabled: true, naturalLanguage: true, ratio: "9:16" } });
  assert.equal(platform.videoConfig()?.ratio, "9:16");
  assert.equal(platform.videoConfig()?.naturalLanguage, true);
  assert.equal(platform.videoConfig()?.apiKey, "muse-secret");
  assert.ok(!stored()?.includes("muse-secret"));
  assert.ok(!JSON.stringify(platform.view()).includes("muse-secret"));
  assert.equal(cfg.llmModel, "original");
  assert.equal(cfg.llmApiKey, "original-secret");
  assert.deepEqual(await platform.draw("cat"), Buffer.from(webp, "base64"));
  assert.deepEqual(calls, [["/v1/images/generations", "Bearer muse-secret", {
    model: "muse-image-2.0", prompt: "cat", n: 1, response_format: "b64_json",
  }]]);
  assert.equal(platform.view().imageNatural, false);
  for (const [prompt, ratio] of [["横屏星空", "16:9"], ["竖屏小猫", "9:16"], ["正方形头像", "1:1"], ["横屏 4：3 风景", "4:3"]]) {
    await platform.draw(prompt);
    assert.equal((calls.at(-1) as [string, string, { aspect_ratio: string }])[2].aspect_ratio, ratio);
  }
  const other = new PlatformModel(db, cfg, "http://other:18610/v1");
  await other.refresh();
  assert.equal(other.videoConfig(), null);
  await assert.rejects(other.draw("cat"), /生图密钥|地址/);
});

function setup() {
  let stored: string | null = null;
  const db = { redis: {
    get: async () => stored,
    eval: async (_script: string, _n: number, _key: string, before: string, after: string) => {
      if (before !== (stored || "")) return 0;
      stored = after || null;
      return 1;
    },
  } } as unknown as Db;
  const cfg = loadConfig({ LLM_API_KEY: "original-secret", LLM_MODEL: "original", LLM_PROVIDER_SECRET: "test-encryption-secret" });
  return { db, cfg, platform: new PlatformModel(db, cfg), stored: () => stored };
}

it("encrypts credentials, refreshes peers, rejects stale saves and restores env", async () => {
  const { db, cfg, platform, stored } = setup();
  const peer = new PlatformModel(db, { ...cfg });
  assert.equal(platform.imageEnabled, false);
  const draft = { ...platform.view(), apiKey: "replacement-secret", model: "new", imageModel: "art", reasoningEffort: "medium" };
  await assert.rejects(platform.save({ ...draft, reasoningEffort: "unsupported" }));
  await platform.save(draft);
  assert.equal(cfg.llmModel, "new");
  assert.ok(stored() && !stored()!.includes("replacement-secret"));
  assert.ok(!JSON.stringify(platform.view()).includes("replacement-secret"));
  await assert.rejects(peer.save(draft), /刷新/);
  await peer.refresh();
  assert.equal(peer.view().model, "new");
  assert.equal(peer.view().imageModel, "art");
  assert.equal(peer.view().reasoningEffort, "medium");
  await platform.save({ ...platform.view(), apiKey: "", model: "other" });
  assert.equal(cfg.llmApiKey, "replacement-secret");
  await platform.reset(platform.view().version);
  assert.equal(cfg.llmApiKey, "original-secret");
  assert.equal(cfg.llmModel, "original");
  assert.equal(platform.imageEnabled, false);
  assert.equal(platform.view().reasoningEffort, undefined);
});

it("requires a new key for a different URL and rejects unsafe targets", async () => {
  const { platform } = setup();
  await assert.rejects(platform.save({ ...platform.view(), baseURL: "https://provider.test/v1", apiKey: "" }), /密钥/);
  for (const url of ["http://example.org", "https://127.0.0.1", "https://user:pw@example.org", "https://example.org/?token=1"]) {
    assert.throws(() => validateEndpoint(url));
  }
});
