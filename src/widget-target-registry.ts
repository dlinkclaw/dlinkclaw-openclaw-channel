/**
 * 2026-11-28 show_widget：sessionKey → 投递目标 的轻量登记表。
 *
 * 为什么需要：核心调用组件呈现器时只给 { sessionKey }，没有 currentMessagingTarget；
 * 而主动出站需要 user:<chatId>-<botId>[-<botType>-<relayId>] 形式的完整目标。
 * 入站消息里这些字段都有，收到时顺手记一份，呈现器再按 sessionKey 取回。
 * 只存最近 200 个会话（Map 插入序淘汰），进程重启后靠新的入站消息重新填充。
 */
export type WidgetTargetEntry = {
    to: string;
    updatedAt: number;
};

const MAX_ENTRIES = 200;

const targets = new Map<string, WidgetTargetEntry>();

export function rememberWidgetTarget(params: {
    sessionKey?: string;
    chatId?: string;
    toAgentId?: string;
    botType?: string;
    relayId?: string;
    isGroup?: boolean;
}): void {
    const { sessionKey, chatId, toAgentId, botType, relayId, isGroup } = params;
    if (!sessionKey || !chatId || !toAgentId) {
        return;
    }
    const prefix = isGroup ? 'group' : 'user';
    const type = botType && botType.length > 0 ? botType : 'dLink';
    // 带 relayId 的 4 段形态是回复式目标，中继可据此直达对应中继；缺失时由中继按 agentId 反查
    const to = relayId && relayId.length > 0
        ? `${prefix}:${chatId}-${toAgentId}-${type}-${relayId}`
        : `${prefix}:${chatId}-${toAgentId}`;
    targets.set(sessionKey, { to, updatedAt: Date.now() });
    if (targets.size > MAX_ENTRIES) {
        const oldest = targets.keys().next();
        if (!oldest.done) {
            targets.delete(oldest.value);
        }
    }
}

export function getWidgetTarget(sessionKey?: string): string | undefined {
    if (!sessionKey) {
        return undefined;
    }
    return targets.get(sessionKey)?.to;
}
