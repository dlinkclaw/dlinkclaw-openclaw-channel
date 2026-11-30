import type { PluginLogger } from "openclaw/plugin-sdk/core";
import { probeMcpServer } from "./mcp-probe.js";

/**
 * 2026-11-30 MCP 管理服务。
 *
 * 【为什么不走专用 RPC】
 * 实测网关方法表里只有 mcp.apps / mcp.authLogin / mcp.json / mcp.tools 这几个配置或 OAuth
 * 相关的方法，**没有 list / status / probe / doctor**。官方文档也写明 Control UI 的 MCP 页
 * 只做配置读写，不启动传输。所以：
 *   - 读：config.get（拿 raw + hash）
 *   - 写：config.patch（JSON merge patch，必须带 baseHash）
 *   - 探测：CLI 子进程 `openclaw mcp probe <name> --json`（唯一能证明真连得上的手段）
 *
 * 【reloadKind】实测 mcp / mcp.servers 都是 hot，写入不需要重启网关。
 */

export type McpServerSpec = {
    enabled?: boolean;
    transport?: "stdio" | "sse" | "streamable-http";
    // stdio
    command?: string;
    args?: Array<string>;
    env?: Record<string, string>;
    cwd?: string;
    // http
    url?: string;
    headers?: Record<string, string>;
    // 通用
    connectionTimeoutMs?: number;
    requestTimeoutMs?: number;
    supportsParallelToolCalls?: boolean;
    auth?: "oauth";
    sslVerify?: boolean;
    toolFilter?: { include?: Array<string>; exclude?: Array<string> };
};

/** 回给客户端的摘要（不含 headers/env 明文值，只给键名与打码后的形态） */
export type McpServerSummary = {
    name: string;
    enabled: boolean;
    transport: "stdio" | "sse" | "streamable-http" | "unknown";
    /** 展示用：`stdio node ./x.js` 或 `streamable-http https://…` */
    launch: string;
    /** 头部/环境变量的键名（值一律不回传，避免凭证泄漏到渲染层） */
    authKeys: Array<string>;
    authMode?: "oauth" | "none";
    connectionTimeoutMs?: number;
    requestTimeoutMs?: number;
    toolFilter?: { include?: Array<string>; exclude?: Array<string> };
    /** 配置本身是否有问题（缺 command/url 等静态检查） */
    configIssue?: string;
};

export type McpProbeResult = {
    name: string;
    ok: boolean;
    /** 探测耗时（ms），用于界面显示 */
    durationMs: number;
    toolCount?: number;
    tools?: Array<{ name: string; description?: string }>;
    resources?: number;
    prompts?: number;
    error?: string;
};

type ConfigSnapshot = { raw: string; hash: string; parsed: Record<string, unknown> };

const MAX_PROBE_MS = 25000;

export class McpService {
    constructor(
        private readonly callGateway: (method: string, params?: unknown) => Promise<any>,
        private readonly logger: PluginLogger
    ) { }

    private log(msg: string, level: "info" | "warn" | "error" = "info") {
        try {
            this.logger[level](`[Mcp] ${msg}`);
        } catch {
            // 日志失败不影响主流程
        }
    }

    /** 取配置快照（raw + hash 一起拿，写入必须用同一个 hash 做乐观锁） */
    async snapshot(): Promise<ConfigSnapshot> {
        const res = await this.callGateway("config.get", {});
        if (!res || typeof res !== "object") {
            throw new Error("config.get 返回为空");
        }
        if (res.valid === false) {
            const issues = Array.isArray(res.issues) && res.issues.length > 0
                ? JSON.stringify(res.issues[0])
                : "配置当前无效";
            throw new Error(`网关配置无效，先修好再管理 MCP：${issues}`);
        }
        return {
            raw: String(res.raw ?? "{}"),
            hash: String(res.hash ?? ""),
            parsed: (res.parsed ?? JSON.parse(String(res.raw ?? "{}"))) as Record<string, unknown>
        };
    }

    private readServers(parsed: Record<string, unknown>): Record<string, McpServerSpec> {
        const mcp = parsed?.mcp as { servers?: Record<string, McpServerSpec> } | undefined;
        return mcp?.servers ?? {};
    }

    /** 打码：只看有没有值，不回传内容 */
    private maskNote(count: number): string {
        return count > 0 ? `${count} 项已配置` : "0 项";
    }

    private summarize(name: string, spec: McpServerSpec): McpServerSummary {
        const commandLike = spec.command && spec.command.trim().length > 0;
        const urlLike = spec.url && spec.url.trim().length > 0;
        const transport: McpServerSummary["transport"] = spec.transport
            ?? (commandLike ? "stdio" : urlLike ? "streamable-http" : "unknown");

        let launch = "";
        if (transport === "stdio") {
            launch = ["stdio", spec.command ?? "", ...(spec.args ?? [])].filter(Boolean).join(" ");
        } else if (urlLike) {
            launch = `${transport} ${spec.url}`;
        }

        const headerKeys = Object.keys(spec.headers ?? {});
        const envKeys = Object.keys(spec.env ?? {});
        const authKeys = [...headerKeys.map((k) => `header:${k}`), ...envKeys.map((k) => `env:${k}`)];

        let configIssue: string | undefined;
        if (transport === "stdio" && !commandLike) {
            configIssue = "缺少启动命令";
        } else if (transport !== "stdio" && !urlLike) {
            configIssue = "缺少服务地址";
        }

        return {
            name,
            enabled: spec.enabled !== false,
            transport,
            launch,
            authKeys,
            authMode: spec.auth === "oauth" ? "oauth" : "none",
            connectionTimeoutMs: spec.connectionTimeoutMs,
            requestTimeoutMs: spec.requestTimeoutMs,
            toolFilter: spec.toolFilter,
            configIssue
        };
    }

    /** 列出所有已保存的 MCP server（纯读配置，不建立任何连接） */
    async list(): Promise<Array<McpServerSummary>> {
        const snap = await this.snapshot();
        const servers = this.readServers(snap.parsed);
        return Object.entries(servers).map(([name, spec]) => this.summarize(name, spec ?? {}));
    }

    /**
     * 新增或覆盖一个 server。
     * 用 merge patch 的语义：只改 mcp.servers.<name> 这一支，其它 server 不受影响。
     */
    async save(params: { name: string; spec: McpServerSpec }): Promise<{ name: string }> {
        const name = (params?.name ?? "").trim();
        if (!name) throw new Error("MCP server 名称不能为空");
        if (name === "__proto__") throw new Error("__proto__ 是保留名，请换一个");
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
            throw new Error("名称只能包含字母、数字、点、下划线、短横线，且不超过 64 字符");
        }
        const spec = params.spec ?? {};
        // 静态校验：与网关 schema 对齐，提前给出人话错误
        const transport = spec.transport ?? (spec.command ? "stdio" : "streamable-http");
        if (transport === "stdio" && !spec.command) throw new Error("stdio 类型必须填写启动命令");
        if (transport !== "stdio" && !spec.url) throw new Error("HTTP/SSE 类型必须填写服务地址");
        if (spec.url && !/^https?:\/\//i.test(spec.url)) throw new Error("服务地址必须以 http:// 或 https:// 开头");

        const snap = await this.snapshot();
        const payload = { mcp: { servers: { [name]: spec } } };
        await this.patch(snap.hash, payload);
        this.log(`saved server=${name} transport=${transport}`);
        return { name };
    }

    /** 只切 enabled，不碰其它字段 */
    async toggle(params: { name: string; enabled: boolean }): Promise<{ name: string; enabled: boolean }> {
        const name = (params?.name ?? "").trim();
        if (!name) throw new Error("名称不能为空");
        const snap = await this.snapshot();
        const servers = this.readServers(snap.parsed);
        if (!servers[name]) throw new Error(`MCP server [${name}] 不存在`);
        await this.patch(snap.hash, { mcp: { servers: { [name]: { enabled: !!params.enabled } } } });
        this.log(`toggle server=${name} enabled=${!!params.enabled}`);
        return { name, enabled: !!params.enabled };
    }

    /** 删除：用 null 让网关按 merge patch 语义删掉这一支 */
    async remove(params: { name: string }): Promise<{ name: string }> {
        const name = (params?.name ?? "").trim();
        if (!name) throw new Error("名称不能为空");
        const snap = await this.snapshot();
        const servers = this.readServers(snap.parsed);
        if (!servers[name]) throw new Error(`MCP server [${name}] 不存在`);
        await this.patch(snap.hash, { mcp: { servers: { [name]: null } } });
        this.log(`removed server=${name}`);
        return { name };
    }

    /**
     * 写入配置。
     * baseHash 冲突（并发写）时不静默吞掉——明确告诉调用方重取后重试。
     */
    private async patch(baseHash: string, payload: unknown): Promise<void> {
        try {
            await this.callGateway("config.patch", { raw: JSON.stringify(payload), baseHash });
        } catch (err) {
            const msg = String((err as Error)?.message ?? err);
            if (/hash|conflict|stale/i.test(msg)) {
                throw new Error("配置已被别处修改，请刷新后重试");
            }
            throw err;
        }
    }

    /**
     * 探测连通性：自己实现 MCP 握手，不依赖 CLI。
     *
     * 为什么不用 `openclaw mcp probe`：它内部是 offlineMcpAction →
     * runWithLocalStateOwner({ onForeignOwner: "refuse" })，网关常驻时必然报
     * "This operation requires exclusive offline state ownership"。生产环境网关不会停，
     * 所以那条路等于不可用。
     *
     * 必须显式触发：这会真的 spawn 子进程 / 发起 HTTP 连接，不能在列表加载时自动跑。
     */
    async probe(params: { name: string }): Promise<McpProbeResult> {
        const name = (params?.name ?? "").trim();
        if (!name) throw new Error("名称不能为空");
        const snap = await this.snapshot();
        const servers = this.readServers(snap.parsed);
        const spec = servers[name];
        if (!spec) throw new Error(`MCP server [${name}] 不存在`);
        if (spec.enabled === false) {
            return { name, ok: false, durationMs: 0, error: "该服务当前处于停用状态，启用后再探测" };
        }

        const transport = spec.transport ?? (spec.command ? "stdio" : "streamable-http");
        const started = Date.now();
        const outcome = await probeMcpServer({
            transport,
            command: spec.command,
            args: spec.args,
            cwd: spec.cwd,
            env: spec.env,
            url: spec.url,
            headers: spec.headers,
            // 探测用配置的连接超时，缺省 15s
            timeoutMs: spec.connectionTimeoutMs && spec.connectionTimeoutMs > 0
                ? Math.min(spec.connectionTimeoutMs + 5000, 60000)
                : undefined
        });
        const durationMs = Date.now() - started;
        this.log(`probe server=${name} transport=${transport} ok=${outcome.ok} tools=${outcome.toolCount} ${durationMs}ms`);
        return {
            name,
            ok: outcome.ok,
            durationMs,
            toolCount: outcome.toolCount,
            tools: outcome.tools.slice(0, 200),
            resources: outcome.resources,
            prompts: outcome.prompts,
            error: outcome.error ?? (outcome.detail ? outcome.detail : undefined)
        };
    }
}
