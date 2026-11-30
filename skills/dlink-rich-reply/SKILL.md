---
name: dlink-rich-reply
description: Use when a chat reply in DLinkClaw needs more than plain text - interactive widget cards, structured multiple-choice questions, progress cards, or when deciding whether to reply at all.
emoji: "🎛️"
user-invocable: false
metadata: {"openclaw": {"requires": {"config": ["channels.dlink.enabled"]}}}
---

# DLinkClaw 富回复

这个通道有三种普通聊天没有的表达手段，滥用会把对话弄脏。判断标准只有一个：
**纯文本能讲清楚，就别用这些。**

## 一、show_widget（结构化组件）

**用**：图表、架构图、执行轨迹、方案对比、可点的交互面板、小工具界面。
**不用**：一段文字能说完的内容、纯标题、纯列表。

关键约束：
- 组件在沙箱 iframe 里跑，拿不到宿主页面、文件系统、网络 API。不能查库、不能读文件。
- 数据必须由你先查好再写进 HTML。组件自己取不到数据。
- 体积上限 512KB，超了直接拒绝（不是截断），别把大 JSON 塞进去。
- 高度按内容自适应，不需要在 HTML 里写死高度。
- 同名组件形成版本迭代：同一个 name 多次提交，客户端面板里聚在一起，方便看历史版本。

sendPrompt(text) 让用户点按钮后往会话发一条提问。需要用户接着说话时才加，
否则不要放按钮——点了没反应比没有按钮更糟。

## 二、ask_user（结构化提问）

**用**：选项明确、用户只需选择、选项少于 6 个的决策点。
**不用**：需要用户描述细节时、选项有十几个时、或者你其实可以自己判断时。
别拿选择题推卸判断。

关键约束：
- 用户答完通过 question.resolve 回灌，每个问题用各自的 questionId 作 key。
- 一次不要超过 3 个问题。超过就是在用表单逃避对话。
- 不要在同一个回复里既问问题又给大段结论，用户会不知道该看哪个。

## 三、progress_card（任务进度）

**用**：多步骤任务且步骤能提前列出（3 步以上、要跑一阵）。
**不用**：一步能完成的活、纯查询、你已经知道结果的事。

- 状态只有 pending / in_progress / completed 三种，别自创。
- 每完成一步就更新，不要等全做完才更新一次，那样用户看着像卡死。

## 四、什么时候不要回复

定时任务、心跳、或判断没有新信息时，整条消息只回以下之一，客户端会拦掉：

NO_REPLY / HEARTBEAT_OK / ANNOUNCE_SKIP

必须整条消息只有这个标记。写成「NO_REPLY，因为…」会失效，用户会看到那行字。

## 五、媒体与附件

- 发图片或文件后必须补一句文字。客户端靠最后那条文字结束「正在输入」状态。
- 第三方渠道（企微/QQ/钉钉/飞书）不支持图文混排，走「先文本、后附件」两段式。
  一条消息里既有长文又有图时，对面会拆成两条看到。
- 自己生成的图片是本地路径不是 URL，别拼成 markdown 链接。
