import { it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { Db } from "@wechat-ai/db";
import { drawOnce, drawPrompt, generateImage, imageDownloadUrl, prepareWechatImage } from "./image-generation.js";
import { sniffImageMime } from "./sticker-security.js";

it("converts only generated WebP for delivery, without modifying the preview", async () => {
  const webp = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvH8AFEAfQkeJVuoCBiOh/AAA=", "base64");
  const jpeg = await prepareWechatImage(webp);
  assert.equal(sniffImageMime(jpeg), "image/jpeg");
  assert.equal(sniffImageMime(webp), "image/webp");
  assert.equal(await prepareWechatImage(jpeg), jpeg);
  await assert.rejects(prepareWechatImage(webp.subarray(0, 13)), /转码/);
});

it("charges only once for competing messages from the same peer", async () => {
  const locks = new Map<string, string>();
  const db = { redis: {
    set: async (key: string) => {
      if (locks.has(key)) return null;
      locks.set(key, "running");
      return "OK";
    },
    get: async (key: string) => locks.get(key),
    eval: async (script: string, _n: number, key: string) => {
      if (script.includes("'DEL'")) locks.delete(key);
      else locks.set(key, "cooldown");
      return 1;
    },
  } } as unknown as Db;
  let calls = 0;
  const generate = async () => { calls++; return Buffer.from("test"); };
  await assert.rejects(drawOnce(db, "a", async () => { throw new Error("failed"); }), /failed/);
  const results = await Promise.allSettled([drawOnce(db, "a", generate), drawOnce(db, "a", generate)]);
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected"]);
  assert.equal(calls, 1);
  await assert.rejects(drawOnce(db, "a", generate), /已生成.*30 秒/);
  await drawOnce(db, "b", generate);
  assert.equal(calls, 2);
});

it("only recognizes explicit drawing requests", () => {
  for (const message of ["/画图 橘猫", "/生图 橘猫", "/draw 橘猫", "帮我生成一张橘猫的图片", "画一只猫", "请生成一张图：猫", "生成一张图。"]) {
    assert.ok(drawPrompt(message), message);
  }
  for (const message of ["怎么生成一张图？", "不要画一只猫", "生成一张表格", "帮我生成一张订单", "画图软件有哪些？", "生成一张图片的提示词"]) {
    assert.equal(drawPrompt(message), null, message);
  }
});

it("blocks unsafe downloads without stripping signed query parameters", () => {
  for (const url of ["http://example.org/a", "https://127.0.0.1/a", "https://[::1]/a", "https://a:b@example.org/a"]) {
    assert.throws(() => imageDownloadUrl(url));
  }
  assert.equal(imageDownloadUrl("https://cdn.example.org/a?sig=abc").search, "?sig=abc");
});

it("uses chat completions with the image model and never retries chargeable errors", async t => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model, messages, stream } = JSON.parse(body);
    const prompt = messages?.[0]?.content;
    calls.push(`${req.url}:${req.headers.authorization}:${model}:${messages?.[0]?.role}:${stream}:${prompt}`);
    if (prompt?.endsWith("failed")) res.statusCode = 503;
    const url = `data:image/png;base64,${png}`;
    const image = { type: "image_url", image_url: { url } };
    const variants: Record<string, unknown> = {
      cat: { images: [image], content: null },
      parts: { content: [{ type: "text", text: "done" }, image] },
      markdown: { content: `完成了！\n![cat](${url})` },
      bad: { content: "data:image/png;base64,YWJj" },
      text: { content: "没有图片" },
      unsafe: { content: "![x](https://127.0.0.1/a)" },
    };
    const message = variants[prompt?.split("\n").at(-1)];
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const cfg = { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: "test", model: "art" };
  assert.deepEqual(await generateImage(cfg, "cat"), Buffer.from(png, "base64"));
  assert.match(calls[0], /^\/v1\/chat\/completions:Bearer test:art:user:false:.*生成.*\ncat$/);
  for (const input of ["parts", "markdown"]) {
    assert.deepEqual(await generateImage(cfg, input), Buffer.from(png, "base64"));
  }
  await assert.rejects(generateImage(cfg, "text"), /未返回图片/);
  await assert.rejects(generateImage(cfg, "unsafe"), /Unsafe/);
  await assert.rejects(generateImage(cfg, "bad"));
  await assert.rejects(generateImage(cfg, "failed"), /503/);
  assert.equal(calls.length, 7);
});
