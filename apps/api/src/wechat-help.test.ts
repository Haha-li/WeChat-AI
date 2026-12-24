import assert from "node:assert/strict";
import { it } from "node:test";
import { wechatHelp } from "./wechat-help.js";

it("matches only standalone help commands and hides disabled sections", () => {
  for (const command of ["/help", " /HELP ", "/帮助", "/菜单", "/命令"]) {
    const text = wechatHelp(command, undefined, false)!;
    assert.match(text, /快捷命令/);
    assert.doesNotMatch(text, /图片|视频|绑定|黑名单/);
  }
  assert.equal(wechatHelp("/help me", undefined, false), null);
  assert.equal(wechatHelp("解释一下 /帮助", undefined, false), null);
});

it("puts each natural language example inside its own enabled section", () => {
  const platform = { imageEnabled: true, imageNatural: true, videoConfig: () => ({ naturalLanguage: true }) };
  const text = wechatHelp("/help", platform, true)!;
  assert.doesNotMatch(text, /\n{3,}/);
  const groups = text.split("\n\n");
  assert.equal(groups.length, 6);
  const [image, video, accounts] = groups.slice(1);
  assert.equal(image.split("  \n").length, 6);
  assert.equal(video.split("  \n").length, 7);
  assert.match(image, /获取图片[\s\S]*自然语言[\s\S]*壁纸/);
  assert.match(video, /获取视频[\s\S]*自然语言[\s\S]*视频/);
  assert.match(accounts, /我的身份/);
  assert.doesNotMatch(text.slice(text.indexOf("账号管理")), /自然语言/);
  const onlyVideo = wechatHelp("/菜单", { ...platform, imageNatural: false }, false)!;
  assert.equal(onlyVideo.match(/自然语言/g)?.length, 1);
  assert.doesNotMatch(onlyVideo, /壁纸/);
  const onlyImage = wechatHelp("/命令", { ...platform, videoConfig: () => null }, false)!;
  assert.doesNotMatch(onlyImage, /视频/);
  assert.match(onlyImage, /壁纸/);
});
