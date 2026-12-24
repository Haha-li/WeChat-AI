import type { ChatCallOptions } from "@wechat-ai/llm";
import type { AppConfig } from "./config.js";

export type WaitOptions = Pick<AppConfig,
  "typingRefreshSec" | "waitHints" | "firstHintSec" | "secondHintSec" | "searchProgress">;

type Stage = Parameters<NonNullable<ChatCallOptions["onProgress"]>>[0];
const hints: Record<Stage, string> = {
  drawing: "正在生成图片，请稍等。",
  searching: "正在联网搜索，稍等一下。",
  searched: "已收到搜索结果，正在整理资料。",
  writing: "正在整理回复，马上发给你。",
};

/** One job owns these timers. Drain bounded iLink sends before the final reply. */
export function startReplyWait(opts: WaitOptions, send: {
  typing: () => Promise<unknown>; hint: (text: string) => Promise<unknown>;
}) {
  let stage: Stage | undefined;
  const timers: NodeJS.Timeout[] = [];
  const pending = new Map<string, Promise<void>>();
  function run(kind: string, action: () => Promise<unknown>): void {
    if (pending.has(kind)) return;
    const task = action().then(() => undefined, () => {
      console.warn(`[worker] wait ${kind} failed`);
    }).finally(() => pending.delete(kind));
    pending.set(kind, task);
  }
  function notify(second: boolean): void {
    const generic = second ? "还在处理，这次需要多一点时间。" : "正在处理，请稍等一下。";
    const text = stage && opts.searchProgress ? hints[stage] : generic;
    run("hint", () => send.hint(text));
  }
  if (opts.typingRefreshSec > 0) {
    timers.push(setInterval(() => run("typing", send.typing), opts.typingRefreshSec * 1000));
  }
  if (opts.waitHints) {
    timers.push(setTimeout(() => notify(false), opts.firstHintSec * 1000));
    if (opts.secondHintSec > opts.firstHintSec) {
      timers.push(setTimeout(() => notify(true), opts.secondHintSec * 1000));
    }
  }
  return {
    progress(value: Stage): void { stage = value; },
    async stop(): Promise<void> {
      for (const timer of timers) clearTimeout(timer);
      await Promise.all(pending.values());
    },
  };
}
