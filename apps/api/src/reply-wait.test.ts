import { it } from "node:test";
import assert from "node:assert/strict";
import { startReplyWait } from "./reply-wait.js";

const config = { typingRefreshSec: 5, waitHints: true, firstHintSec: 10, secondHintSec: 30, searchProgress: true };

it("uses real search stages, caps hints and cancels typing on completion", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const hints: string[] = [];
  let typing = 0;
  const wait = startReplyWait(config, {
    typing: async () => { typing++; }, hint: async text => { hints.push(text); },
  });
  t.mock.timers.tick(5000);
  assert.equal(typing, 1);
  assert.equal(hints.length, 0);
  wait.progress("searching");
  t.mock.timers.tick(5000);
  await new Promise<void>(resolve => setImmediate(resolve));
  wait.progress("searched");
  t.mock.timers.tick(20000);
  await wait.stop();
  const count = typing;
  t.mock.timers.tick(120000);
  assert.equal(typing, count);
  assert.equal(hints.length, 2);
  assert.match(hints[0]!, /搜索/);
  assert.match(hints[1]!, /整理/);
});

it("never sends late hints for fast replies or when disabled", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let count = 0;
  const send = async () => { count++; };
  await startReplyWait(config, { typing: send, hint: send }).stop();
  const off = startReplyWait({ ...config, typingRefreshSec: 0, waitHints: false }, { typing: send, hint: send });
  t.mock.timers.tick(60000);
  await off.stop();
  assert.equal(count, 0);
});
