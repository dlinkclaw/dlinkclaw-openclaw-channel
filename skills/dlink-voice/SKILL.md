---
name: dlink-voice
description: Use when handling voice in DLinkClaw - sending a spoken reply, dealing with an incoming voice message, or diagnosing why text-to-speech / transcription is unavailable on this machine.
emoji: "🎙️"
user-invocable: false
metadata: {"openclaw": {"requires": {"config": ["channels.dlink.enabled"]}}}
---

# DLinkClaw 语音（TTS / STT）

语音不是核心自带能力，而是**本机扩展能力**（ext_capabilities）：要用 Docker 起一个
Voicebox 服务，或者用系统 TTS。所以「能不能发语音」取决于**这台机器装没装**，不是代码问题。

## 说话前先确认可用性

不要假设语音能用。第一步查状态：客户端设置里的「扩展能力」，或对应脚本的 status。
没装就是没装，别反复重试——直接告诉用户「本机未安装语音能力，可在设置 → 扩展能力里安装」。

三个可选实现（同一入口，不同引擎）：

| 目录 | 说明 |
|---|---|
| workrelay-speak | Kokoro 引擎，Docker 部署，50+ 预设音色，开箱即用 |
| workrelay-speak-luxtts | LuxTTS，音质更好，依赖更重 |
| workrelay-speak-qwen | 通义千问语音，需要 API Key |

## 发语音的规则

- 语音消息本身**不携带文字**。关键信息必须同时用文字发一遍，否则用户静音环境下等于没收到。
- 语音适合：讲故事、总结、朗读长文。不适合：代码、表格、需要复制的内容、多步骤操作说明。
- 一段超过 2 分钟的内容不要做成一条语音。拆开，或者改用文字。
- 合成失败（服务没起、音色不存在）时**不要重试第二次**，直接退化成文字回复并说明原因。

## 收到语音消息时

客户端会先把语音转成文字再交给 agent（走 workrelay-transcribe）。
如果转写服务没起，你会收到「无法分析」之类的占位内容而不是文字。此时：

- 不要猜内容，也不要编造用户说了什么。
- 直接说「这条语音我没能识别到内容」，并请用户改用文字。
- 如果用户需要，再帮他确认转写服务是否需要启动。

## 常见故障

| 现象 | 原因 |
|---|---|
| 发了语音但对方听不到 | 语音文件是本地路径，没上传成功；检查附件是否真的发出去 |
| 语音是空的（0 字节） | 图文/语音混发时被拆成两段，语音段丢了内容；改成分开发 |
| 转写一直失败 | 本地 faster-whisper 服务未启动，或模型未下载 |
| TTS 报音色不存在 | 引擎换了但音色 id 还是旧的；按当前引擎的预设音色重选 |
