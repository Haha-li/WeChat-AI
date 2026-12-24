interface HelpFeatures {
  imageEnabled: boolean;
  imageNatural: boolean;
  videoConfig(): { naturalLanguage: boolean } | null;
}

export function wechatHelp(text: string, platform: HelpFeatures | undefined, p2p: boolean): string | null {
  if (!/^\/(help|帮助|菜单|命令)$/i.test(text.trim())) return null;
  const groups = ["📖 AI 助手 · 快捷命令\n/help、/帮助、/菜单、/命令：查看本菜单"];
  if (platform?.imageEnabled) {
    const lines = [
      "🎨 图片生成",
      "/画图 描述：生成图片（也可用 /生图、/draw）",
      "/获取图片：重发最近一张图（缓存最多 30 分钟）",
      "/重发图片：同 /获取图片",
      "示例：/画图 一只橘猫，16:9",
    ];
    if (platform.imageNatural) lines.push("自然语言：帮我画一张星空壁纸");
    groups.push(lines.join("\n"));
  }
  const video = platform?.videoConfig();
  if (video) {
    const lines = [
      "🎬 视频生成",
      "/视频 描述：根据文字生成视频",
      "/图生视频 描述：2 分钟内接着发一张参考图",
      "/视频进度：查看最近任务的进度",
      "/获取视频：重发最近的成片，不重新生成",
      "示例：/视频 一只橘猫在草地奔跑，5秒",
    ];
    if (video.naturalLanguage) lines.push("自然语言：生成一个小猫跳舞的视频");
    groups.push(lines.join("\n"));
  }
  if (p2p) groups.push(
    "👤 账号管理\n/绑定 验证码：绑定平台账号\n/解绑：解除绑定\n/我的身份：查看绑定身份和会话状态",
    "💬 好友对话\n@用户名：发起对话\n/同意、/拒绝：处理对话请求\n/取消请求：撤回邀请\n/断开：结束好友对话，恢复 AI 聊天",
    "🚫 黑名单\n/拉黑 用户名：加入黑名单\n/取消拉黑 用户名：移出黑名单\n/黑名单：查看列表",
  );
  // WeChat can collapse single line breaks. Keep commands in separate paragraphs.
  return groups.map(group => group.replaceAll("\n", "\n\n")).join("\n\n\n");
}
