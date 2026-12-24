import { createHash, randomUUID } from "node:crypto";
import { getContextToken, K, type Db, type Peer } from "@wechat-ai/db";
import type { ILinkClient, InboundMediaRef } from "@wechat-ai/ilink";
import { assertSafeStickerImage } from "./sticker-security.js";
import { createVideo, downloadVideo, videoSettings, videoStatus, type VideoConfig } from "./video-media.js";

type Session = { botId: string; peerId: string };
type Input = Session & { text: string; mediaRefs?: InboundMediaRef[] };
type Task = Session & {
  id: string; endpoint: string; deadline: number; state: "pending" | "failed" | "ready" | "sent" | "timeout";
  progress: number;
};
type Host = {
  config: () => VideoConfig | null;
  client: (botId: string) => ILinkClient | undefined;
  workerId: string;
};
const command = /^\/(视频进度|获取视频|图生视频|视频)(?:[\s:：]+([\s\S]*))?$/;
// Only explicit requests should spend video credits. Leave ordinary questions to chat.
export function videoCommand(text: string): string {
  const value = text.replace(/^(?:请|麻烦)?\s*(?:帮我|给我|帮忙)?\s*/, "");
  if (/^(?:刚才的|我的)?视频(?:生成好了吗|做好了吗|进度(?:怎么样|如何)?|生成到哪了|生成完了吗)[？?。！!]*$/.test(value)) return "/视频进度";
  if (/^(?:把)?(?:刚才的|上一个|上次的)?视频(?:再发|重发)(?:一次|一遍)?(?:给我)?[。！!]*$/.test(value)) return "/获取视频";
  if (/不要|不用|别生成|先不|暂不|提示词|教程|脚本|文案|分镜稿|生成器|软件|模型推荐|多少钱|怎么|如何|是否|需要多久|[?？]|吗[。！!]*$/.test(value)) return text;
  if (/^(?:让(?:这张|这个)?(?:图片|照片|图)动起来|(?:把|将|用)(?:这张|这个)?(?:图片|照片|图)(?:生成|做成|制作成|转成|变成|转换成)(?:一段|一个)?视频)/.test(value)) return `/图生视频 ${value}`;
  if (!/^(?:生成|制作|做|创建)(?:一段|一个|个|段|短视频|视频|\d+\s*秒)/.test(value)) return text;
  if (!/视频/.test(value) || /视频(?:的)?(?:封面|图片|海报|标题|字幕|链接|介绍|方案|描述|代码|模板|如何|需要)/.test(value)) return text;
  return `/视频 ${value}`;
}

function videoOverrides(prompt: string, cfg: VideoConfig): VideoConfig | string {
  const seconds = /(-?\d+(?:\.\d+)?)\s*秒/.exec(prompt);
  const ratio = /(\d+)\s*[:：]\s*(\d+)/.exec(prompt);
  const orientation = /竖屏/.test(prompt) ? "9:16" : /横屏/.test(prompt) ? "16:9" : cfg.ratio;
  const result = videoSettings.safeParse({ ...cfg,
    duration: seconds ? Number(seconds[1]) : cfg.duration,
    ratio: ratio ? `${ratio[1]}:${ratio[2]}` : orientation,
  });
  if (!result.success) return "请使用 4–30 秒的整数时长，画幅支持 16:9、9:16、1:1、4:3、3:4、21:9。未提交任务。";
  return { ...cfg, ...result.data };
}

const keyOf = (p: Session) => K.videoJob(p.botId, p.peerId);
const origin = (cfg: VideoConfig) => createHash("sha256").update(cfg.baseURL).digest("hex");
const retention = 86400;
const statusText = {
  failed: "视频生成失败，可重新发送 /视频 和描述。",
  ready: "视频已生成，发送 /获取视频 可取回成片。",
  sent: "视频已发送。需要重发请发送 /获取视频。",
  timeout: "等待超时，已停止自动轮询。发送 /获取视频 可检查原任务，不会重新生成。",
};

/** Per-session Redis leases serialize commands and polling across replicas. */
export class VideoJobs {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private cursor = 0;
  private readonly references = new Map<string, { prompt: string; expires: number }>();
  constructor(private db: Db, private host: Host) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => console.warn("[video] poll failed; task retained"));
    }, 10000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.references.clear();
  }

  private async authorized(p: Session): Promise<boolean> {
    const [peer, owner] = await Promise.all([
      this.db.getJson<Peer>(K.peer(p.botId, p.peerId)), this.db.redis.get(K.botLease(p.botId)),
    ]);
    return owner === this.host.workerId && peer?.approved === 1 && !!this.host.client(p.botId);
  }

  private async exclusive(key: string, fn: () => Promise<string>): Promise<string> {
    const token = randomUUID();
    const lock = `${key}:lock`;
    if (!await this.db.redis.set(lock, token, "EX", 480, "NX")) return "正在处理视频任务，请稍后查看。";
    try {
      return await fn();
    } finally {
      await this.db.redis.eval("if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0", 1, lock, token);
    }
  }

  private async save(task: Task): Promise<void> {
    const key = keyOf(task);
    const tx = this.db.redis.multi().set(key, JSON.stringify(task), "EX", retention);
    if (task.state === "pending") tx.zadd(K.videoDue, Date.now() + 9000, key);
    else tx.zrem(K.videoDue, key);
    const result = await tx.exec();
    if (!result || result.some(([err]) => err)) throw new Error("video state write failed");
  }

  /** Commands run after P2P routing and before the ordinary vision/LLM pipeline. */
  async handle(input: Input): Promise<string | null> {
    const key = keyOf(input);
    const cfg = this.host.config();
    const text = input.text.trim();
    const match = command.exec(cfg?.naturalLanguage && !text.startsWith("/") ? videoCommand(text) : text);
    const ref = input.mediaRefs?.find(r => r.kind === "image");
    const waiting = this.references.get(key);
    const followup = ref && !input.text.trim() && waiting && waiting.expires > Date.now();
    if (!match && !followup) {
      this.references.delete(key);
      return null;
    }
    this.references.delete(key);
    if (!cfg) return "视频生成未启用，请联系管理员。";
    if (!await this.authorized(input)) return "视频功能仅对已审批的私聊用户开放。";
    const action = match?.[1] || "图生视频";
    const prompt = (match ? match[2] : waiting?.prompt)?.trim();
    return this.exclusive(key, async () => {
      const task = await this.db.getJson<Task>(key);
      if (action === "视频进度") return this.status(task);
      if (action === "获取视频") return this.retrieve(task, cfg);
      if (task?.state === "pending") return this.status(task);
      if (!prompt || prompt.length > 2000) return `请发送 /${action} 加 1–2000 字画面描述。`;
      const options = videoOverrides(prompt, cfg);
      if (typeof options === "string") return options;
      if (action === "图生视频" && !ref) return this.waitForImage(key, prompt);
      return this.submit(input, options, { prompt, ref: action === "图生视频" ? ref : undefined });
    });
  }

  private waitForImage(key: string, prompt: string): string {
    if (this.references.size >= 500) return "当前等待图片的任务较多，请稍后再试。";
    this.references.set(key, { prompt, expires: Date.now() + 120000 });
    return "请在 2 分钟内单独发送一张有权使用的图片作为首帧，收到后将提交生视频任务。";
  }

  private status(task: Task | null): string {
    if (!task) return "暂无视频任务。";
    if (task.state !== "pending") return statusText[task.state];
    return `视频正在生成，当前进度 ${task.progress}%。发送 /视频进度 可查看。`;
  }

  private async reference(botId: string, ref: InboundMediaRef): Promise<string> {
    const client = this.host.client(botId);
    if (!client) throw new Error("bot offline");
    const maxBytes = 4 * 1024 * 1024;
    const { data } = await client.downloadMedia(ref, { maxBytes });
    const { mime } = assertSafeStickerImage(data, undefined, { maxBytes });
    return `data:${mime};base64,${data.toString("base64")}`;
  }

  private async submit(p: Session, cfg: VideoConfig, input: { prompt: string; ref?: InboundMediaRef }): Promise<string> {
    const image = input.ref ? await this.reference(p.botId, input.ref) : undefined;
    if (!await this.authorized(p)) return "会话不可用，未提交任务。";
    const id = await createVideo(cfg, input.prompt, image);
    await this.save({ botId: p.botId, peerId: p.peerId, id, endpoint: origin(cfg),
      deadline: Date.now() + cfg.timeoutMinutes * 60000, state: "pending", progress: 0 });
    return "视频任务已提交，可继续聊天。发送 /视频进度 查询，/获取视频 取回成片。";
  }

  private async update(task: Task, cfg: VideoConfig): Promise<void> {
    const info = await videoStatus(cfg, task.id);
    task.progress = info.progress ?? task.progress;
    if (info.status === "completed") task.state = "ready";
    if (["failed", "cancelled", "canceled", "error"].includes(info.status)) task.state = "failed";
    await this.save(task);
  }

  private async retrieve(task: Task | null, cfg: VideoConfig): Promise<string> {
    if (!task || task.state === "failed") return this.status(task);
    if (task.endpoint !== origin(cfg)) return "生图服务地址已变更，无法获取原任务。";
    if (task.state === "timeout") await this.update(task, cfg);
    if (task.state !== "ready" && task.state !== "sent") return this.status(task);
    return this.deliver(task, cfg);
  }

  private async target(task: Task) {
    if (!await this.authorized(task)) return;
    const contextToken = await getContextToken(this.db, task.botId, task.peerId);
    const client = this.host.client(task.botId);
    const cfg = this.host.config();
    if (!client || !contextToken || !cfg || origin(cfg) !== task.endpoint) return;
    return { client, peer: { toUserId: task.peerId, contextToken } };
  }

  private async deliver(task: Task, cfg: VideoConfig): Promise<string> {
    try {
      const video = await downloadVideo(cfg, task.id);
      const target = await this.target(task);
      if (!target) return statusText.ready;
      await target.client.sendVideo({ ...target.peer, video });
      task.state = "sent";
      await this.save(task).catch(() => console.warn("[video] sent, status update failed"));
      console.info(`[video] sent bytes=${video.length}`);
      return "";
    } catch (err) {
      const detail = err instanceof Error && err.message.startsWith("stage=") ? err.message : "download/encode/send";
      console.warn(`[video] delivery failed ${detail}`);
      return "视频已生成，但取片或发送失败。请发 /获取视频 重试，不会重新生成。";
    }
  }

  private async poll(key: string, cfg: VideoConfig): Promise<string> {
    const task = await this.db.getJson<Task>(key);
    if (!task || task.state !== "pending") {
      await this.db.redis.zrem(K.videoDue, key);
      return "";
    }
    if (Date.now() >= task.deadline) {
      task.state = "timeout";
      await this.save(task);
      return this.notify(task, cfg);
    }
    if (!await this.authorized(task) || task.endpoint !== origin(cfg)) return "";
    await this.db.redis.zadd(K.videoDue, "XX", Date.now() + 10000, key);
    await this.update(task, cfg);
    return this.notify(task, cfg);
  }

  private async notify(task: Task, cfg: VideoConfig): Promise<string> {
    if (task.state === "pending") return "";
    const message = task.state === "ready" && cfg.autoSend ? await this.deliver(task, cfg) : this.status(task);
    const target = message && await this.target(task);
    if (target) await target.client.sendText({ ...target.peer, text: message });
    return "";
  }

  private async pollOwned(key: string, cfg: VideoConfig): Promise<void> {
    const task = await this.db.getJson<Task>(key);
    if (task && !this.host.client(task.botId) && task.deadline > Date.now()) return;
    await this.exclusive(key, () => this.poll(key, cfg));
  }

  /** One bounded batch at a time; persisted deadlines survive worker restarts. */
  async tick(): Promise<void> {
    for (const [key, ref] of this.references) if (ref.expires <= Date.now()) this.references.delete(key);
    const cfg = this.host.config();
    if (!cfg || this.busy) return;
    this.busy = true;
    try {
      const keys = await this.db.redis.zrangebyscore(K.videoDue, 0, Date.now(), "LIMIT", this.cursor, 50);
      // Rotate past jobs belonging to other nodes even when their bot is offline.
      this.cursor = keys.length === 50 ? this.cursor + 50 : 0;
      for (let i = 0; i < keys.length; i += 2) {
        await Promise.all(keys.slice(i, i + 2).map(key => this.pollOwned(key, cfg)
          .catch(() => console.warn("[video] poll failed; retrying status only"))));
      }
    } finally { this.busy = false; }
  }
}
