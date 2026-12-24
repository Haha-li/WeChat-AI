import { it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { Db } from "@wechat-ai/db";
import { drawOnce, drawPrompt, generateImage, imageDownloadUrl, prepareWechatImage, RecentImages, resendImage } from "./image-generation.js";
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

it("resends only the latest picture to its own session until expiry", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cache = new RecentImages();
  cache.put("bot:a", Buffer.from("one"));
  cache.put("bot:a", Buffer.from("two"));
  assert.equal(cache.get("bot:a").toString(), "two");
  assert.throws(() => cache.get("bot:b"), /未重新生成/);
  assert.equal(resendImage("把刚才的图片再发给我", true), true);
  assert.equal(resendImage("把刚才的图片再发给我", false), false);
  assert.equal(resendImage("/获取图片", false), true);
  t.mock.timers.tick(1800000);
  assert.throws(() => cache.get("bot:a"), /未重新生成/);
});

it("routes image requests separately from videos and chat", () => {
  for (const text of ["给我来张猫咪壁纸", "帮我做一个微信头像", "请帮我画一张16:9的星空壁纸", "画一幅水墨画", "来一张猫咪的图"]) {
    assert.ok(drawPrompt(text), text);
    assert.equal(drawPrompt(text, false), null);
  }
  for (const text of ["帮我生成一个图片动起来的视频", "让这张图片动起来", "不要生成图片", "帮我制作一张图片的教程", "生成一张图片需要多少钱", "生成一张图片可以吗", "帮我生成一张照片的提示词"]) {
    assert.equal(drawPrompt(text), null, text);
  }
  assert.equal(drawPrompt("/画图 橘猫", false), "橘猫");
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
