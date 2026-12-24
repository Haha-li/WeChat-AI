import assert from "node:assert/strict";
import { it } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { K, type Db } from "@wechat-ai/db";
import type { ILinkClient } from "@wechat-ai/ilink";
import { VideoJobs } from "./video-jobs.js";
import { videoSettings } from "./video-media.js";

function storage() {
  const values = new Map<string, string>();
  const due = new Set<string>();
  const tx = {
    set(key: string, value: string) { values.set(key, value); return tx; },
    zadd(_set: string, _time: number, key: string) { due.add(key); return tx; },
    zrem(_set: string, key: string) { due.delete(key); return tx; },
    exec: async () => [[null, 1]],
  };
  const db = {
    getJson: async (k: string) => JSON.parse(values.get(k) || "null"),
    redis: {
      get: async (k: string) => values.get(k),
      set: async (k: string, v: string) => { if (values.has(k)) return null; values.set(k, v); return "OK"; },
      eval: async (_script: string, _count: number, k: string) => values.delete(k),
      multi: () => tx, zrangebyscore: async () => [...due], zadd: async () => 1, zrem: tx.zrem,
    },
  } as unknown as Db;
  return { db, values };
}

it("rejects invalid controls and defaults to disabled", () => {
  assert.equal(videoSettings.parse({}).enabled, false);
  assert.throws(() => videoSettings.parse({ duration: 100 }));
  assert.throws(() => videoSettings.parse({ ratio: "bad" }));
});

it("isolates approved peers, resumes polling, retries delivery without creating another video", async t => {
  const { db, values } = storage();
  const requests: Record<string, unknown>[] = [];
  const mp4 = Buffer.from("0000ftypisom00000000");
  let status = "processing";
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer muse");
    if (req.url === "/v1/videos/vid_1/content") return res.end(mp4);
    if (req.url === "/v1/videos/vid_1") return res.end(JSON.stringify({ status, progress: 53 }));
    assert.equal(req.url, "/v1/videos");
    assert.equal(req.method, "POST");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    return res.end(JSON.stringify({ id: "vid_1", status: "queued" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const cfg = { ...videoSettings.parse({ enabled: true, transcode: false }), baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: "muse" };
  const sent: Buffer[] = [];
  const notes: string[] = [];
  let fail = true;
  const client = {
    sendVideo: async (p: { video: Buffer; contextToken: string }) => {
      if (fail) throw new Error("offline");
      assert.equal(p.contextToken, "latest");
      sent.push(p.video);
    },
    sendText: async (p: { text: string }) => notes.push(p.text),
    downloadMedia: async () => ({ data: Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvH8AFEAfQkeJVuoCBiOh/AAA=", "base64") }),
  } as unknown as ILinkClient;
  const host = { workerId: "worker", config: () => cfg, client: () => client };
  const jobs = new VideoJobs(db, host);
  const input = { botId: "bot", peerId: "peer", text: "/视频 海边" };
  values.set(K.botLease("bot"), "worker");
  values.set(K.contextToken("bot", "peer"), "latest");
  assert.match((await jobs.handle(input))!, /审批/);
  values.set(K.peer("bot", "peer"), JSON.stringify({ approved: 1 }));
  assert.equal(await jobs.handle({ ...input, text: "普通对话" }), null);
  await Promise.all([jobs.handle(input), jobs.handle(input)]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].duration, 5);
  assert.equal(requests[0].aspect_ratio, "16:9");
  assert.equal(requests[0].model, "muse-video-2.0");
  const restarted = new VideoJobs(db, host);
  await restarted.tick();
  assert.match((await restarted.handle({ ...input, text: "/视频进度" }))!, /53%/);
  status = "completed";
  await restarted.tick();
  assert.match(notes[0], /获取视频/);
  fail = false;
  await restarted.handle({ ...input, text: "/获取视频" });
  assert.deepEqual(sent, [mp4]);
  assert.equal(requests.length, 1);
  assert.match((await restarted.handle({ ...input, text: "/图生视频 让云飘动" }))!, /2 分钟/);
  await restarted.handle({ ...input, text: "", mediaRefs: [{ kind: "image", index: 0 }] });
  assert.match(String(requests[1].reference_image), /^data:image\/webp;base64,/);
  assert.ok(!values.get(K.videoJob("bot", "peer"))!.includes("base64"));
  await restarted.tick();
  assert.equal(sent.length, 2);
});
