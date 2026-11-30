/**
 * 2026-11-30 MCP 探测（自实现握手）。
 *
 * 【为什么不用 CLI】
 * `openclaw mcp probe` 内部走 offlineMcpAction → runWithLocalStateOwner({ onForeignOwner: "refuse" })，
 * 网关运行时必然抛 "This operation requires exclusive offline state ownership"。
 * 生产环境网关常驻，这条路等于不可用。所以这里自己实现 MCP 握手：
 *   stdio：spawn 子进程，按 JSON-RPC 换行分隔通信
 *   HTTP ：POST JSON-RPC（streamable-http 可能回 SSE，做了兼容解析）
 * 只做「能否连通 + 能列出哪些工具」，不落地运行时、不缓存连接。
 */

import { spawn } from "child_process";

export type ProbeTool = { name: string; description?: string };

export type ProbeOutcome = {
    ok: boolean;
    toolCount: number;
    tools: Array<ProbeTool>;
    resources?: number;
    prompts?: number;
    error?: string;
    /** 诊断细节（初始化阶段的报错原文，便于用户改配置） */
    detail?: string;
};

const PROTOCOL_VERSION = "2024-11-05";
const CLIENT_INFO = { name: "dlinkclaw-client", version: "1" };

type JsonRpcMessage = {
    jsonrpc?: string;
    id?: number | string;
    result?: any;
    error?: { code?: number; message?: string };
    method?: string;
};

const rpc = (id: number, method: string, params?: unknown) => ({
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params })
});

/** tools/list 的 result 形状在 2024-11-05 与更早版本间有差异，做宽松归一 */
const normalizeTools = (list: unknown): Array<ProbeTool> => {
    if (!Array.isArray(list)) return [];
    const out: Array<ProbeTool> = [];
    for (const raw of list) {
        const item = raw as { name?: unknown; description?: unknown };
        const name = typeof item?.name === "string" ? item.name : "";
        if (!name) continue;
        const tool: ProbeTool = { name };
        if (typeof item?.description === "string") tool.description = item.description;
        out.push(tool);
    }
    return out;
};

const countOf = (value: unknown): number | undefined => {
    if (Array.isArray(value)) return value.length;
    if (value && typeof value === "object" && Array.isArray((value as { items?: unknown }).items)) {
        return ((value as { items: Array<unknown> }).items).length;
    }
    return undefined;
};

/* ────────────────────────── stdio ────────────────────────── */

function probeStdio(params: {
    command: string;
    args?: Array<string>;
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs: number;
}): Promise<ProbeOutcome> {
    return new Promise((resolve) => {
        const { command, args = [], cwd, env, timeoutMs } = params;
        let settled = false;
        let buffer = "";
        let stage: "init" | "tools" | "resources" | "prompts" | "done" = "init";
        let tools: Array<ProbeTool> = [];
        let resources: number | undefined;
        let prompts: number | undefined;
        let stderrTail = "";

        const finish = (outcome: ProbeOutcome) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
                child.kill("SIGTERM");
            } catch {
                // 进程可能已退出
            }
            resolve(outcome);
        };

        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(command, args, {
                cwd: cwd && cwd.length > 0 ? cwd : undefined,
                env: { ...process.env, ...(env ?? {}) },
                stdio: ["pipe", "pipe", "pipe"]
            });
        } catch (err) {
            resolve({ ok: false, toolCount: 0, tools: [], error: `启动失败：${String((err as Error)?.message ?? err)}` });
            return;
        }

        const timer = setTimeout(() => {
            finish({
                ok: false,
                toolCount: 0,
                tools: [],
                error: `探测超时（${timeoutMs}ms）`,
                detail: stderrTail.trim().slice(-500) || undefined
            });
        }, timeoutMs);

        child.on("error", (err) => {
            finish({
                ok: false,
                toolCount: 0,
                tools: [],
                error: `无法启动命令：${err.message}`,
                detail: stderrTail.trim().slice(-500) || undefined
            });
        });

        child.stderr?.on("data", (chunk: Buffer) => {
            stderrTail += chunk.toString("utf8");
            if (stderrTail.length > 4000) stderrTail = stderrTail.slice(-2000);
        });

        const send = (payload: unknown) => {
            try {
                child.stdin?.write(JSON.stringify(payload) + "\n");
            } catch {
                // stdin 已关闭时忽略，由超时兜底
            }
        };

        const onMessage = (msg: JsonRpcMessage) => {
            if (msg.error && stage === "init") {
                finish({
                    ok: false,
                    toolCount: 0,
                    tools: [],
                    error: `初始化被拒绝：${msg.error.message ?? msg.error.code ?? "unknown"}`,
                    detail: stderrTail.trim().slice(-500) || undefined
                });
                return;
            }
            if (msg.id === 1 && msg.result) {
                send({ jsonrpc: "2.0", method: "notifications/initialized" });
                stage = "tools";
                send(rpc(2, "tools/list", {}));
                return;
            }
            if (msg.id === 2) {
                tools = normalizeTools(msg.result?.tools);
                stage = "resources";
                send(rpc(3, "resources/list", {}));
                return;
            }
            if (msg.id === 3) {
                resources = countOf(msg.result?.resources);
                stage = "prompts";
                send(rpc(4, "prompts/list", {}));
                return;
            }
            if (msg.id === 4) {
                prompts = countOf(msg.result?.prompts);
                stage = "done";
                finish({ ok: true, toolCount: tools.length, tools, resources, prompts });
            }
        };

        child.stdout?.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            let idx = buffer.indexOf("\n");
            while (idx >= 0) {
                const line = buffer.slice(0, idx).trim();
                buffer = buffer.slice(idx + 1);
                if (line.length > 0) {
                    try {
                        const msg = JSON.parse(line) as JsonRpcMessage;
                        // 服务端主动通知（日志/进度）没有 id，跳过
                        if (msg.id !== undefined) onMessage(msg);
                    } catch {
                        // 非 JSON 行（部分服务会打印 banner）忽略
                    }
                }
                idx = buffer.indexOf("\n");
            }
        });

        child.on("exit", (code) => {
            if (stage === "done") return;
            finish({
                ok: false,
                toolCount: 0,
                tools: [],
                error: `服务在探测完成前退出（code=${code ?? "null"}）`,
                detail: stderrTail.trim().slice(-500) || undefined
            });
        });

        // 先发 initialize
        send(rpc(1, "initialize", {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { roots: { listChanged: false } },
            clientInfo: CLIENT_INFO
        }));
    });
}

/* ────────────────────────── HTTP ────────────────────────── */

/** 从 SSE 响应体里抽出 JSON-RPC 消息（streamable-http 常用） */
function parseSse(text: string): Array<JsonRpcMessage> {
    const out: Array<JsonRpcMessage> = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
        const dataLines = block
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim());
        if (dataLines.length === 0) continue;
        try {
            out.push(JSON.parse(dataLines.join("\n")) as JsonRpcMessage);
        } catch {
            // 忽略非 JSON data 块
        }
    }
    return out;
}

async function probeHttp(params: {
    url: string;
    headers?: Record<string, string>;
    timeoutMs: number;
}): Promise<ProbeOutcome> {
    const { url, headers = {}, timeoutMs } = params;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const sessionHeaders: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers
    };

    const post = async (payload: unknown) => {
        const res = await fetch(url, {
            method: "POST",
            headers: sessionHeaders,
            body: JSON.stringify(payload),
            signal: controller.signal
        });
        const text = await res.text();
        const sid = res.headers.get("mcp-session-id");
        if (sid) sessionHeaders["mcp-session-id"] = sid;
        const messages = text.trimStart().startsWith("event:")
            ? parseSse(text)
            : (() => {
                try {
                    return [JSON.parse(text) as JsonRpcMessage];
                } catch {
                    return [] as Array<JsonRpcMessage>;
                }
            })();
        return { status: res.status, ok: res.ok, messages, text };
    };

    try {
        const init = await post(rpc(1, "initialize", {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { roots: { listChanged: false } },
            clientInfo: CLIENT_INFO
        }));
        const initMsg = init.messages.find((m) => m.id === 1);
        if (!init.ok || !initMsg) {
            const errMsg = initMsg?.error?.message ?? (init.text.slice(0, 200) || `HTTP ${init.status}`);
            return { ok: false, toolCount: 0, tools: [], error: `初始化失败：${errMsg}` };
        }
        // 通知类消息服务端可能回 202 空体，不校验
        await post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => undefined);

        const list = await post(rpc(2, "tools/list", {}));
        const listMsg = list.messages.find((m) => m.id === 2);
        const tools = normalizeTools(listMsg?.result?.tools);
        clearTimeout(timer);

        if (!listMsg) {
            return {
                ok: false,
                toolCount: 0,
                tools: [],
                error: `工具列表获取失败：${list.text.slice(0, 200) || `HTTP ${list.status}`}`
            };
        }
        return { ok: true, toolCount: tools.length, tools };
    } catch (err) {
        const aborted = (err as Error)?.name === "AbortError";
        return {
            ok: false,
            toolCount: 0,
            tools: [],
            error: aborted ? `探测超时（${timeoutMs}ms）` : `连接失败：${String((err as Error)?.message ?? err)}`
        };
    } finally {
        clearTimeout(timer);
    }
}

export function probeMcpServer(params: {
    transport: "stdio" | "sse" | "streamable-http";
    command?: string;
    args?: Array<string>;
    cwd?: string;
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
}): Promise<ProbeOutcome> {
    const timeoutMs = params.timeoutMs && params.timeoutMs > 0 ? params.timeoutMs : 15000;
    if (params.transport === "stdio") {
        if (!params.command) {
            return Promise.resolve({ ok: false, toolCount: 0, tools: [], error: "缺少启动命令" });
        }
        return probeStdio({
            command: params.command,
            args: params.args,
            cwd: params.cwd,
            env: params.env,
            timeoutMs
        });
    }
    if (!params.url) {
        return Promise.resolve({ ok: false, toolCount: 0, tools: [], error: "缺少服务地址" });
    }
    return probeHttp({ url: params.url, headers: params.headers, timeoutMs });
}
