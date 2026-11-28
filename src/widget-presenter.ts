import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { getAnyDLClient } from "./client/client-manager.js";
import { getDLLogger } from "./runtime.js";
import { getWidgetTarget } from "./widget-target-registry.js";

/**
 * 2026-11-28 show_widget 通道呈现器。
 *
 * 核心只在两种情况下向模型暴露 show_widget：
 *   1) 发起本次运行的客户端声明了 inline-widgets 能力（Control UI / 原生 App）；
 *   2) 插件注册了 target=current_channel 的组件呈现器，且 match() 同步命中。
 * dLink 客户端走第 2 条：插件把核心拼好的完整 HTML 当作一条消息投给中继，
 * 客户端用沙箱 iframe(srcdoc) 渲染 —— 不依赖客户端能否直连网关 HTTP。
 */

/** 组件 HTML 上限：超过直接拒绝，让模型自己精简（不静默截断） */
const MAX_WIDGET_BYTES = 512 * 1024;

function byteLength(text: string): number {
    return Buffer.byteLength(text, "utf8");
}

/** 组件名：同名组件客户端可原地更新；标题过长时截断，避免脏字段 */
function widgetName(title: string): string {
    const trimmed = (title ?? "").trim();
    return trimmed.length > 0 ? trimmed.slice(0, 64) : "widget";
}

function resolveTarget(context: {
    currentMessagingTarget?: string;
    sessionKey?: string;
    deliveryContext?: { to?: string };
}): string | undefined {
    // 优先级：显式目标 → 本次运行的投递上下文 → 入站消息登记的兜底
    const explicit = context?.currentMessagingTarget?.trim();
    if (explicit && explicit.length > 0) return explicit;
    const delivered = context?.deliveryContext?.to?.trim();
    if (delivered && delivered.length > 0) return delivered;
    return getWidgetTarget(context?.sessionKey);
}

export function registerDLWidgetPresenter(api: OpenClawPluginApi, channelId: string): void {
    const logger = getDLLogger();
    // 首次匹配时打一次上下文，便于确认核心给的字段形态（排障用，之后不再打）
    let matchLogged = false;

    const register = (api as unknown as { registerWidgetPresenter?: (p: unknown) => void }).registerWidgetPresenter;
    logger.info(`[Widget] registerWidgetPresenter available=${typeof register === "function"}`);
    if (typeof register !== "function") {
        logger.warn("[Widget] 当前 OpenClaw 版本没有组件呈现器 API，show_widget 不会对该通道开放");
        return;
    }

    api.registerWidgetPresenter({
        target: "current_channel",
        description: "Show the widget as an inline card in the DLinkClaw chat transcript",
        capabilities: { sourceKinds: ["html"], maxSourceBytes: MAX_WIDGET_BYTES },
        // 必须是同步判定：核心只在唯一命中时才采用该呈现器。
        // 注意：核心给的这几个字段形态不稳定（可能是 dlink、dlink:default、accountId 等），
        // 所以任一信号命中即接管，不再因为一个不像通道 id 的值就提前 return false。
        match: (context) => {
            const candidates = [context.currentChannelId, context.messageChannel, context.nativeChannelId];
            for (const candidate of candidates) {
                if (typeof candidate === "string" && candidate.length > 0
                    && candidate.split(":")[0].toLowerCase() === channelId.toLowerCase()) {
                    return true;
                }
            }
            const sessionKey = context.sessionKey;
            const hit = typeof sessionKey === "string"
                && sessionKey.toLowerCase().includes(`:${channelId.toLowerCase()}`);
            if (!matchLogged) {
                matchLogged = true;
                logger.info(`[Widget] match ctx=${JSON.stringify(context)} => ${hit}`);
            }
            return hit;
        },
        availability: async () => {
            if (!getAnyDLClient()) {
                return {
                    ok: false,
                    error: { code: "unavailable", message: `${channelId} 通道当前未连接，无法展示组件。` }
                };
            }
            return { ok: true, value: { available: true } };
        },
        present: async ({ document, title, context }) => {
            const client = getAnyDLClient();
            if (!client) {
                return {
                    ok: false,
                    error: { code: "unavailable", message: `${channelId} 通道当前未连接，无法展示组件。` }
                };
            }
            logger.info(`[Widget] present context=${JSON.stringify(context)}`);
            const to = resolveTarget(context);
            if (!to) {
                return {
                    ok: false,
                    error: {
                        code: "presentation_error",
                        message: "无法定位当前会话的投递目标，组件未发送。"
                    }
                };
            }
            const html = document?.html ?? "";
            if (html.length === 0) {
                return {
                    ok: false,
                    error: { code: "presentation_error", message: "组件内容为空，未发送。" }
                };
            }
            if (byteLength(html) > MAX_WIDGET_BYTES) {
                return {
                    ok: false,
                    error: {
                        code: "presentation_error",
                        message: "组件过大（上限 512KB），请精简后重试。"
                    }
                };
            }
            try {
                const res = await client.sendWidget({
                    to,
                    html,
                    title,
                    name: widgetName(title),
                    height: 0,
                    sessionKey: context.sessionKey
                });
                logger.info(`[Widget] presented to[${to}] messageId=${res.messageId} bytes=${byteLength(html)}`);
                return {
                    ok: true,
                    value: {
                        kind: "message",
                        receipt: {
                            primaryPlatformMessageId: res.messageId,
                            platformMessageIds: [res.messageId],
                            parts: [{ platformMessageId: res.messageId, kind: "card", index: 0 }],
                            sentAt: Date.now()
                        }
                    }
                };
            } catch (error) {
                logger.error(`[Widget] present failed: ${String(error)}`);
                return {
                    ok: false,
                    error: { code: "presentation_error", message: String(error) }
                };
            }
        }
    });
}
