
import EventEmitter from 'events';
// 2026-09-06 适配 openclaw 2026.9.1：根入口已移除，改从 core 导入
import { OpenClawConfig, PluginLogger } from 'openclaw/plugin-sdk/core';
import { AccumulatorsStatus, AutoReplyOpts, buildDLReplyMessage, messagePreviewHandler } from './message.js';
import { BotType, DLArchiveSession, DLKind, DLMessage, DLMessagePayload, DLResolvedAccount, MessageStatus } from './types.js';
import mqtt from 'mqtt';
import { DLHttp } from './dl-http.js';
import { decryptAesEcbPkcs5 } from './crypto.js';
import { AUTO_RELAY_API, AUTO_RELAY_PERSONA, AUTO_RELAY_APPROVAL_EVENT, AUTO_RELAY_UPLOAD, AUTO_RELAY_PERMISSION_CHECK, AUTO_RELAY_MODEL_CATALOG, AUTO_RELAY_MODEL_CHECK, AUTO_RELAY_SESSION_SYNC } from './const.js';
import { CmdHandler, createCmdHandler } from '../services/index.js';
import { CmdMessage, CmdResponse, CmdResult, EventType } from '../services/types.js';
import { uuidStr } from '../utils.js';
//import { getDLRuntime } from '../runtime.js';


export type DLContext = {
    account: DLResolvedAccount,
    channelId: string,
    cfg: OpenClawConfig,
    rbotId?: string
}

export interface DLMessageContext {
    ctx: DLContext,
    msg: DLMessagePayload,
    accStatus: AccumulatorsStatus
}

export type DLReceiveMessageHandler = (topic: string, msg: DLMessagePayload) => void;


export interface MqttConfig {
    url: string
    port: number
    websocketPort: number
    serverId: string
    qos: 0 | 1 | 2
    userName: string
    password: string
    willTopic: string
    serverTopics: Array<string>
    clientTopics: Array<string>
    openUserTopics: Array<string>
    openUserNotifyTopics: Array<string>
    /** 2026-10-21：团队创建人 empId（owner-only 能力校验） */
    ownerEmpId?: string
}

export class DLClient extends EventEmitter {
    private ctx: DLContext;
    private mqttConfig: MqttConfig | null = null;
    private mqttClient: mqtt.MqttClient | null = null;
    private cmdHandler: CmdHandler | null = null;
    private readonly http: DLHttp;
    private readonly logger: PluginLogger;
    private readonly accountLog: string;
    private lastInboundAt: number | null = null;
    //private runtime: PluginRuntime | null = null;
    constructor(ctx: DLContext, logger: PluginLogger) {
        super();
        this.ctx = ctx;
        this.logger = logger;
        this.accountLog = `account[${ctx.account.accountId}] [DL-Client.ts]`;
        const { baseUrl, apiKey, secret } = ctx.account.config;
        this.http = new DLHttp({ baseUrl, apiKey, secret }, logger);
        this.initCmdHandler();
    }

    /**
     * 2026-09-16 修复（石头哥报：加同事后 model.list / session.list 全空）：
     * cmdHandler 原来只在构造函数里创建一次，任何把它置空的路径（stop / 刷新配置）
     * 都会导致「此后永远为 null」→ 所有 cmd 请求失败且不可自愈（只能重启 openclaw 网关）。
     * 抽成幂等方法后，start() 会兜底重建。
     */
    private initCmdHandler(): void {
        if (this.cmdHandler) {
            return;
        }
        const cfg = this.ctx.cfg;
        if (cfg.gateway?.auth?.token) {
            const token = cfg.gateway.auth.token.toString();
            const gatewayUrl = 'ws://127.0.0.1:18789';
            this.cmdHandler = createCmdHandler({
                cfg,
                channelId: this.ctx.channelId,
                gatewayUrl,
                token,
                baseUrl: this.ctx.account.config.baseUrl
            }, this, this.logger)
        }
    }

    /**
     * 2026-10-26：拉取当前会话所属 agent 的人格与生效约定（人设注入用）。
     * 失败返回 null，调用方降级为不注入，不影响正常对话。
     */
    async fetchPersona(sessionKey: string, agentId?: string): Promise<any | null> {
        try {
            const body: Record<string, string> = { sessionKey };
            if (agentId) {
                body.agentId = agentId;
            }
            const data = await this.http.post<any>(AUTO_RELAY_PERSONA, body);
            return data ?? null;
        } catch (e) {
            this.logger.warn(`fetchPersona failed: ${e}`);
            return null;
        }
    }

    /**
     * 2026-10-31 模型授权二次校验：应用模型覆盖前调用中继。
     */
    async checkModel(sessionKey: string, provider: string, model: string): Promise<any> {
        const data = await this.http.post<any>(AUTO_RELAY_MODEL_CHECK, { sessionKey, provider, model });
        return data ?? null;
    }

    /**
     * 2026-10-31 模型目录上报：握手后把归一化的 provider/model 列表推给中继，
     * 供客户端按规则过滤与切换校验使用。
     */
    async pushModelCatalog(payload: Record<string, unknown>): Promise<any> {
        try {
            // 2026-10-31 修正：中继 http 客户端签名会对参数做 trim，数组会报 value.trim is not a function；
            // 这里统一序列化为字符串参数提交，由中继侧反序列化。
            return await this.http.post<any>(AUTO_RELAY_MODEL_CATALOG, { payload: JSON.stringify(payload) });
        } catch (e) {
            this.logger.warn('pushModelCatalog failed: ' + String(e));
            return null;
        }
    }

    /**
     * 2026-10-31 档位权限：应用 presetId 之前回调中继校验。
     * 中继按 sessionKey 反查 agent 与操作人，插件不参与鉴权判定。
     */
    async checkPermission(sessionKey: string, presetId: string): Promise<any> {
        const data = await this.http.post<any>(AUTO_RELAY_PERMISSION_CHECK, { sessionKey, presetId });
        return data ?? null;
    }

    /** 2026-10-27 把审批请求交给中继（由中继扇出给最多三人） */
    async pushApprovalEvent(payload: Record<string, unknown>): Promise<any> {
        try {
            const data = await this.http.post<any>(AUTO_RELAY_APPROVAL_EVENT, payload as any);
            return data ?? null;
        } catch (e) {
            this.logger.warn(`pushApprovalEvent failed: ${e}`);
            return null;
        }
    }
    private async fetchConfig() {
        const url = `/guest/mqtt/getConfig/${this.ctx.account.config.apiKey}`;
        const res = await this.http.get<string>(url);
        if (res) {
            const secret = this.ctx.account.config.secret;
            const mqttConfig = decryptAesEcbPkcs5(res, secret);
            if (mqttConfig) {
                this.logger.info(`mqttconfig:${JSON.stringify(mqttConfig)}`)
                const topics = mqttConfig.serverTopics;
                const messageTopic = topics.find(item => item.endsWith('/message'));
                const cmdTopic = topics.find(item => item.endsWith('/cmd'));
                this.mqttConfig = { ...mqttConfig, serverTopics: [messageTopic!, cmdTopic!] };
                return;
            }
        }
        throw new Error(`Failed to get config!`);
    }

    private async changeConnectStatus(status: 'start' | 'stop') {
        const url = '/guest/relayBot/changeConnectStatus/' + this.ctx.account.config.apiKey;
        // 2026-11-01 带上报时间戳：中继按 last-write-wins 处理，
        // 避免旧进程延迟到达的 stop(false) 覆盖新进程的 start(true)。
        // 注：dl-http 的 genSign 会自动附加 timestamp（毫秒），中继按它做 last-write-wins，
        // 这里不需要再单独传 ts。
        const p = {
            connect: status === 'start' ? 'true' : 'false'
        }
        return await this.http.post(url, p);
    }

    /**
     * 2026-11-01 start 上报失败重试：单次网络抖动不该让连接状态永久停 false。
     */
    private async changeConnectStatusWithRetry(status: 'start' | 'stop', attempts: number = 3): Promise<void> {
        for (let i = 0; i < attempts; i++) {
            try {
                await this.changeConnectStatus(status);
                return;
            } catch (e) {
                this.logger.warn('changeConnectStatus(' + status + ') attempt ' + (i + 1) + ' failed: ' + String(e));
                if (i < attempts - 1) {
                    await new Promise<void>((resolve) => setTimeout(resolve, 500 * (i + 1)));
                }
            }
        }
    }

    private async connect(): Promise<void> {
        if (!this.mqttConfig) {
            await this.fetchConfig();
        }
        const config = this.mqttConfig!;
        const connectionUrl = `mqtt://${config.url}:${config.port}`;
        const rbotId = config.clientTopics[0].split('/')[1]
        const msgTopic = config.clientTopics.filter((item) => item.endsWith('/message'))[0];
        const cmdTopic = config.clientTopics.filter((item) => item.endsWith('/cmd'))[0]
        const account = this.ctx.account;
        return new Promise((resolve, reject) => {
            this.mqttClient = mqtt.connect(connectionUrl, {
                clientId: `openclaw_${account.accountId}_${rbotId}_${Date.now()}`,
                username: config.userName,
                password: config.password,
                qos: config.qos as 0 | 1 | 2,
                clean: true,
                reconnectPeriod: 5000,
                connectTimeout: 30000
            } as mqtt.IClientOptions);

            this.mqttClient.on("connect", () => {
                this.logger.info(`${this.accountLog} Connected to broker`);
                this.mqttClient?.subscribe([msgTopic, cmdTopic], { qos: config.qos }, (err: Error | null) => {
                    if (err) {
                        this.logger.error(`${this.accountLog} Subscribe error:${err}`);
                    } else {
                        this.logger.info(`${this.accountLog} Subscribed to topic:[${msgTopic}, ${cmdTopic}]`);
                        this.ctx.rbotId = rbotId;
                    }
                    resolve();
                });
            });

            this.mqttClient.on("message", (topic: string, message: Buffer) => {
                try {
                    this.logger.debug ?? (`${this.accountLog} Topic: ${topic}, Received message:${message}`);
                    const payload = JSON.parse(message.toString());
                    this.receiveEventHandle(topic, payload)
                } catch (err) {
                    this.logger.error(`${this.accountLog} Failed to parse message:${String(err)}`);
                }
            });

            this.mqttClient.on("error", (err: Error) => {
                this.logger.error(`${this.accountLog} Connection error:${err}`);
                reject(err);
            });

            this.mqttClient.on("close", () => {
                this.logger.warn(`${this.accountLog} Connection closed`);
                if (this.closeHandler != null) {
                    this.closeHandler();
                }
            });

            this.mqttClient.on("reconnect", () => {
                this.logger.info(`${this.accountLog} Reconnecting...`);
            });

            // try {
            //     this.runtime = getDLRuntime();
            //     if (this.runtime) {
            //         this.runtime.events.onAgentEvent(event => {
            //             this.logger.warn(`中间文本 >>> ${JSON.stringify(event)}`)
            //             if (event?.stream === "assistant" && event.data?.phase === "commentary" && event.data?.text) {
            //                // this.logger.warn(`中间文本 >>> ${event.data?.text}`)
            //             }
            //         })
            //         this.logger.info(`runtime.events.onAgentEvent事件注册成功...`)
            //     }
            // } catch (e) {
            //     this.logger.error(`${this.accountLog} ${new String(e)}`);
            // }
        });
    }

    private async receiveEventHandle(topic: string, msg: DLMessagePayload | CmdMessage) {
        if (topic.endsWith('/cmd')) {
            // 2026-09-15 方案A（石头哥确认）：服务端在新增/移除授权成员后，会往 bot 的 cmd topic
            // 发一个轻量信号 {"type":"event","event":"openUserChanged"}。
            // 插件收到后重新拉取 mqtt 配置并重连，让 openUserTopics 立刻是最新的
            // （否则新用户收不到 onTick / onHealth / onSessionsChanged 等事件推送）。
            // 只重连插件自身的 MQTT，不重启 openclaw 网关。
            if ((msg as { event?: string } | null)?.event === 'openUserChanged') {
                void this.refreshConfigAndReconnect();
                return;
            }
            const cmdMessage = msg as CmdMessage;
            let result: CmdResponse = {
                requestId: cmdMessage.requestId,
                success: false,
                error: 'CMD 处理器未初始化',
                timestamp: Date.now()
            }
            if (this.cmdHandler?.isReady()) {
                const res = await this.cmdHandler.handleCmdMessage(cmdMessage);
                result = {
                    ...res,
                    requestId: result.requestId
                }
            }
            if (cmdMessage.from) {
                await this.publishCmdResultToDLClient(cmdMessage.from, result, "1")
            } else {
                await this.publishCmdResultToServer(result, '1');
            }
            return;
        }
        this.lastInboundAt = Date.now();
        const accStatus = messagePreviewHandler(msg as DLMessagePayload, this.ctx.account.accountId, this.logger);
        const t = this.emit('message', {
            "ctx": this.ctx,
            "msg": msg,
            "accStatus": accStatus
        }, this);
        if (!t) {
            this.logger.error('DLClient Event[message] emit fail!');
        }
    }

    private closeHandler() {
        const t = this.emit('close');
        if (!t) {
            this.logger.warn(`DLClient account[${this.ctx.account.accountId}] Event[close] emit fail!`);
        }
    }

    private publish(topic: string, payload: string, sqos?: '0' | '1' | '2'): Promise<void> {
        const qos = (sqos ? parseInt(sqos) : (this.mqttConfig?.qos ?? 0)) as (0 | 1 | 2);
        return new Promise((reslove, reject) => {
            this.mqttClient!.publish(
                topic,
                payload,
                { qos },
                (error) => {
                    if (error) {
                        const errorStr = String(error);
                        this.logger.error(`${this.accountLog} Publish error:${errorStr}`);
                        reject(errorStr)
                    } else {
                        //this.logger.info(`${this.accountLog} Published to ${topic}`);
                        reslove();
                    }
                }
            );
        })
    }

    getLastInboundAt() {
        return this.lastInboundAt;
    }

    isConnected() {
        return this.mqttClient?.connected ?? false;
    }

    async start() {
        // 2026-09-16 修复：cmdHandler 缺失就补建（幂等），保证 start() 可重入、不再出现
        // “start 之后 RPC 永久失效”的情况。
        if (!this.cmdHandler) {
            this.initCmdHandler();
        }
        if (!this.isConnected()) {
            await this.connect();
        }
        if (this.cmdHandler) {
            await this.cmdHandler.initialize();
        }
        await this.changeConnectStatusWithRetry('start');
    }

    async stop() {
        // 2026-10-19：关闭阶段必须有界。MQTT end 回调或 HTTP 上报只要有一个不返回，
        // 网关的 drain 就会一直等（systemd TimeoutStopSec 默认 15 分钟），表现为重启卡死。
        if (this.mqttClient) {
            await Promise.race([
                new Promise<void>((resolve) => {
                    this.mqttClient!.end(true, () => {
                        this.mqttClient = null;
                        this.logger.warn(`DLClient account[${this.ctx.account.accountId}] Disconnected`);
                        if (this.cmdHandler) {
                            this.cmdHandler.cleanup();
                        }
                        this.cmdHandler = null;
                        this.mqttConfig = null;
                        resolve();
                    });
                }),
                new Promise<void>((resolve) => setTimeout(() => {
                    this.logger.warn(`DLClient account[${this.ctx.account.accountId}] mqtt end timeout(3s), force continue`);
                    this.mqttClient = null;
                    this.cmdHandler = null;
                    this.mqttConfig = null;
                    resolve();
                }, 1200)),
            ]);
        }
        try {
            await Promise.race([
                this.changeConnectStatus('stop'),
                new Promise<void>((resolve) => setTimeout(resolve, 2000)),
            ]);
        } catch (e) {
            this.logger.warn(`DLClient changeConnectStatus(stop) failed: ${String(e)}`);
        }
    }

    /**
     * 2026-09-15 方案A（石头哥确认）：重新拉取 mqtt 配置（含 openUserTopics）。
     * 触发时机：服务端新增/移除授权成员后，会往 bot 的 cmd topic 发 openUserChanged 信号。
     *
     * 2026-09-16 修复（石头哥报：加同事后 model.list / session.list 全部为空）：
     * 原实现是「断连 + 置空 cmdHandler + 重连」，有致命副作用——cmdHandler 只在构造函数
     * 里创建一次，置空后 start() 不会重建 → 所有 cmd RPC 永久失效，只能重启 openclaw 网关恢复。
     * 而本方法的目的只是刷新 openUserTopics——它是 publishEventToDLClient（L348）实时读取的，
     * 与 MQTT 订阅目标（clientTopics）、Gateway WS 通道都无关 → 只刷新配置即可，不断连、不重连。
     */
    /** 2026-10-21：团队创建人（终端等 owner-only 能力使用） */
    getOwnerEmpId(): string | undefined {
        return this.mqttConfig?.ownerEmpId;
    }

    async refreshConfigAndReconnect(): Promise<void> {
        try {
            await this.fetchConfig();
            this.logger.info(`${this.accountLog} mqtt 配置已刷新（openUserTopics 已更新，未重连）`);
        } catch (e) {
            this.logger.error(`${this.accountLog} 刷新 mqtt 配置失败（保持旧配置）: ${String(e)}`);
        }
    }

    async exeCmd(cmdMessage: CmdMessage) {
        if (this.cmdHandler?.isReady()) {
            return await this.cmdHandler.handleCmdMessage(cmdMessage);
        }
    }

    async publishEventToDLClient(payload: any, event: EventType, sqos?: '0' | '1' | '2', to?: string): Promise<void> {
        const timestamp = Date.now();
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const api_key = this.ctx.account.config.apiKey;
        const message: CmdResult = {
            apiKey: api_key,
            type: 'event',
            event: event,
            payload: payload,
            agentBrand: 'openClaw',
            timestamp,
            timezone
        }
        if (to && to.length > 0) {
            this.logger.info(`推送客户端事件消息, topic= ${to}`,)
            try {
                await this.publish(to, JSON.stringify(message), sqos);
                return;
            } catch (e) {
                this.logger.error(String(e))
            }
            return;
        }
        const openUserTopics = this.mqttConfig?.openUserTopics ?? []
        //this.logger.info(`推送客户端事件消息, topics= [${openUserTopics}]`,)
        for (const topic of openUserTopics) {
            try {
                await this.publish(topic, JSON.stringify(message), sqos);
            } catch (e) {
                this.logger.error(String(e))
            }
        }
    }

    async publishCmdResultToDLClient(topic: string, playload: CmdResponse, sqos?: '0' | '1' | '2'): Promise<void> {
        const timestamp = Date.now();
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const api_key = this.ctx.account.config.apiKey;
        const message: CmdResult = {
            apiKey: api_key,
            type: 'cmd',
            payload: playload,
            agentBrand: 'openClaw',
            timestamp,
            timezone
        }
        return await this.publish(topic, JSON.stringify(message), sqos);
    }

    async publishEventToServer(playload: any, event: EventType, sqos?: '0' | '1' | '2'): Promise<void> {
        const topic = this.mqttConfig?.serverTopics[1];
        if (!topic) {
            return;
        }
        const timestamp = Date.now();
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const api_key = this.ctx.account.config.apiKey;
        const message: CmdResult = {
            apiKey: api_key,
            type: 'event',
            event: event,
            payload: playload,
            agentBrand: 'openClaw',
            timestamp,
            timezone
        }
        return await this.publish(topic, JSON.stringify(message), sqos);
    }

    async publishCmdResultToServer(playload: CmdResponse, sqos?: '0' | '1' | '2'): Promise<void> {
        const topic = this.mqttConfig?.serverTopics[1];
        if (!topic) {
            return;
        }
        const timestamp = Date.now();
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const api_key = this.ctx.account.config.apiKey;
        const message: CmdResult = {
            apiKey: api_key,
            type: 'cmd',
            payload: playload,
            agentBrand: 'openClaw',
            timestamp,
            timezone
        }
        return await this.publish(topic, JSON.stringify(message), sqos);
    }

    async publishToServer(params: {
        streamId: string,
        content: string,
        finish: boolean,
        kind: DLKind,
        mediaFiles?: Array<string>,
        session?: DLArchiveSession,
        /** 2026-11-27 ask_user：问题标识，需原样透传给中继 */
        askUser?: { questionId: string; questions?: Array<any> }
    }, autoParams?: AutoReplyOpts) {
        const { streamId, content, finish, mediaFiles, session, kind, askUser } = params;
        if (!this.mqttClient || !this.mqttConfig) {
            throw new Error(`${this.accountLog} client not connected`);
        }

        const message = buildDLReplyMessage({
            streamId,
            content,
            finish,
            kind,
            askUser
        });

        if (!message) {
            if (autoParams) {
                const { toAgent, contactId, relayId, chatId, notifyUrl, isGroup, botType } = autoParams;
                this.logger.info(`${this.accountLog} streamId:[${streamId}] has been cleaned up due to overdue. current use autoSend...`);
                const data: Record<string, string> = {
                    "chatId": chatId,
                    "botType": botType,
                    "group": isGroup ? "true" : "false",
                    "content": content ?? "",
                    "notifyUrl": notifyUrl ?? "",
                    "toAgent.id": toAgent.id,
                    "toAgent.sessionKey": toAgent.sessionKey,
                    "contactId": contactId ?? '',
                    "relayId": relayId,
                    "relayType": "openClaw"
                }
                // 2026-11-27 ask_user：过期自动补发同样要带问题 id
                if (askUser) {
                    data["askUser.questionId"] = askUser.questionId;
                }
                if (session) {
                    data["archiveSession.archived"] = session.archived ? 'true' : 'false';
                    data["archiveSession.sessionKey"] = session.sessionKey;
                    if (session.newSessionKey) {
                        data["archiveSession.newSessionKey"] = session.newSessionKey;
                    }
                    if (session.runId) {
                        data["archiveSession.runId"] = session.runId;
                    }
                }
                let res: string | undefined
                if (mediaFiles && mediaFiles.length > 0) {
                    res = await this.http.upload<string>(AUTO_RELAY_API, mediaFiles, data);
                } else if (data.content.length > 0) {
                    res = await this.http.post<string>(AUTO_RELAY_API, data);
                }
                return {
                    autoRelay: true,
                    reqId: res
                };
            }
            this.logger.error(`${this.accountLog} streamId:[${streamId}] has been cleaned up due to overdue.`);
            return {
                autoRelay: true
            }
        }

        const now = Date.now();
        if (message.relayTimeRhreshold && now > message.relayTimeRhreshold) {
            //超时回复使用主动回复
            this.logger.info(`${this.accountLog} Over the reply time, take the initiative to reply!`);
            message.notify = true;
        }

        if (mediaFiles && mediaFiles.length > 0) {
            this.logger.info(`${this.accountLog} upload media files..`);
            const data: Record<string, string> = {
                "streamId": streamId
            }
            const res = await this.http.upload<string[]>(AUTO_RELAY_UPLOAD, mediaFiles, data);
            if (res && res.length > 0) {
                this.logger.info(`${this.accountLog} upload media files success!`);
            }
        }

        if (session) {
            message.archiveSession = { ...session }
        }

        const topic = this.mqttConfig.serverTopics[0];
        try {
            await this.publish(topic, JSON.stringify(message));
            return {
                autoRelay: false,
                reqId: message.streamId
            }
        } catch (e) {
            throw e
        }
    }

    /**
     * 减轻服务端负担，将处理状态直接推送到客户端(处理结果走服务端)
     * @param params 
     */
    async publishProcessingState(params: {
        streamId: string,
        content: string,
        status: MessageStatus,
        runId?: string,
        kind: DLKind,
    }) {
        const { streamId, content, kind, status, runId } = params;
        if (!this.mqttClient || !this.mqttConfig) {
            throw new Error(`${this.accountLog} client not connected`);
        }
        const message = buildDLReplyMessage({
            streamId,
            content,
            finish: false,
            kind,
            runId
        });
        if (!message) {
            this.logger.error(`[publishProcessingState]${this.accountLog} streamId:[${streamId}] has been cleaned up due to overdue.`);
            return;
        }
        const now = Date.now();
        if (message.relayTimeRhreshold && now > message.relayTimeRhreshold) {
            this.logger.error(`[publishProcessingState]${this.accountLog} Over the reply time, take the initiative to reply!`);
            return;
        }

        const fromUsers = message.fromUsers ?? [];
        if (fromUsers.length === 0) {
            this.logger.warn(`[publishProcessingState]${this.accountLog} from users is empty, can not send message status!`);
            return;
        }

        //if (kind === 'plan' && message.contactType === 'group') {
            //群组时中间态消息就不回传了，显得消息太杂
            //return;
        //}

        let result_content = message.payload;
        if (kind !== 'patch' && kind !== 'plan' && kind !== 'block') {
            if (result_content.length > 200) {
                result_content = result_content.substring(0, 200)
            }
        }
        const toAgent = message.toAgent;
        const sessionKey = toAgent.sessionKey;
        for (const user of fromUsers) {
            const msg: DLMessage = {
                msgId: uuidStr(36),
                streamId,
                chatId: message.chatId,
                sender: {
                    id: toAgent.id,
                    nickname: toAgent.nickname,
                    avatar: toAgent.avatarUrl,
                    jobPost: toAgent.jobPost
                },
                receiver: {
                    id: user.id,
                    nickname: user.nickname
                },
                contactType: message.contactType,
                contactId: message.contactId,
                botType: message.botType,
                payload: result_content,
                createdAt: Date.now(),
                timezone: message.timezone!,
                status,
                finish: message.finish,
                kind,
                sessionKey,
                runId,
                relayType: 'openClaw'
            }
            try {
                await this.publish(user.chatTopic, JSON.stringify(msg));
            } catch (e) {
                this.logger.error(String(e))
            }
        }
    }

    async downloadFileRaw(url: string, botType: BotType) {
        return await this.http.downloadFileRaw(url, { botType });
    }

    /**
     * 对码成功回调通知
     */
    async approved(ok: boolean): Promise<void> {
        const url = '/guest/relayBot/approved/' + this.ctx.rbotId;
        const p: Record<string, string> = {
            "approved": ok ? "true" : "false"
        }
        await this.http.post(url, p);
    }

    /**
     * 2026-11-04 会话索引同步：插件 -> 中继。
     * 复杂结构走 payload JSON 字符串，匹配中继 ExtBotCtl.agentSessionSync 的表单签名。
     */
    async syncAgentSessions(params: { agentId: string; payload: string }): Promise<any> {
        const data: Record<string, string> = {
            agentId: params.agentId,
            payload: params.payload
        };
        return await this.http.post<any>(AUTO_RELAY_SESSION_SYNC, data);
    }

    /** 2026-11-28 媒体生成用量：由 index.ts 注入到 services 的计数实现 */
    private mediaUsageSink?: (tool: string) => void;

    setMediaUsageSink(fn: (tool: string) => void) {
        this.mediaUsageSink = fn;
    }

    /** 记录一次媒体生成成功（image/video/music_generate） */
    recordMediaGeneration(tool: string) {
        try { this.mediaUsageSink?.(tool); } catch { /* 统计失败不影响主流程 */ }
    }
    async autoReply(params: {
        to: string,
        text?: string,
        mediaFiles?: Array<string>
    }): Promise<{ channel: string; messageId: string; chatId: string }> {
        const { to: rawTo, text, mediaFiles } = params;
        const { channelId, account } = this.ctx;
        const config = account.config;

        if (!config.configured) {
            throw new Error(`${channelId} account[${account.accountId}] not configured`);
        }
        if ((!text || text.length === 0) && (!mediaFiles || mediaFiles.length === 0)) {
            throw new Error(`${channelId} account[${account.accountId}] content is empty!`);
        }

        // 2026-11-27 过滤控制标记：主动回复/任务投递走的是 autoReply（经中继，第三方渠道也会收到），
        // NO_REPLY 等标记不该发出去。纯标记且无附件 → 直接吞掉。
        const CONTROL_TOKENS = new Set(['NO_REPLY', 'HEARTBEAT_OK', 'ANNOUNCE_SKIP', 'REPLY_SKIP']);
        const upperText = (text ?? '').trim().toUpperCase();
        if (upperText.length > 0 && CONTROL_TOKENS.has(upperText) && (!mediaFiles || mediaFiles.length === 0)) {
            this.logger.info(`${channelId} account[${account.accountId}] 过滤控制标记消息(autoReply) >>> ${upperText}`);
            return { channel: channelId, messageId: '', chatId: '' };
        }

        // 从 to 中解析 sessionKey 与渠道列表
        // 2026-11-06 投递目标格式：
        //   dlink:user:<empId>-<botId>[#sk=<sessionKey>][#ch=<ewx,qq,dd,feishu>]
        //   带键段可任意省略，不会出现空段。兼容历史位置式（#<sessionKey>[#<channels>]）。
        // ⚠️ 不能用 lastIndexOf('#'): 多段时会把渠道段误当成 sessionKey。
        const hashParts = rawTo.split('#');
        const to = hashParts[0];
        let sessionKey: string | undefined;
        let channels: Array<string> = [];
        let channelsExplicit = false;
        let positional = 0;
        for (const seg of hashParts.slice(1)) {
            const s = seg.trim();
            if (/^sk=/i.test(s)) {
                const v = s.slice(3).trim();
                sessionKey = v.length > 0 ? v : undefined;
                continue;
            }
            if (/^ch=/i.test(s)) {
                channels = s.slice(3).split(',').map(v => v.trim()).filter(v => v.length > 0);
                channelsExplicit = true;
                continue;
            }
            // 历史位置式：空段也占用槽位，否则 `#<空>#ewx` 会把 ewx 误判成 sessionKey
            if (positional === 0) {
                sessionKey = s.length > 0 ? s : undefined;
                positional = 1;
            } else if (positional === 1) {
                channels = s.split(',').map(v => v.trim()).filter(v => v.length > 0);
                channelsExplicit = true;
                positional = 2;
            }
        }

        const channelPrefix = new RegExp(`^${channelId}:`, "i");
        const chat_id = to.replace(channelPrefix, "");
        const isGroup = /^group:/i.test(chat_id);
        const strArr = chat_id.replace(/^(group|user):/i, "").split("-");
        const chatId = strArr[0];
        const botId = strArr[1];
        // 旧格式第3段是 botType；新格式没有这一段，用渠道列表首项兜底
        const legacyBotType = strArr.length > 2 && strArr[2] && !strArr[2].includes(':') ? strArr[2] : undefined;
        const relayId = legacyBotType ? strArr[3] : strArr[2];
        const botType = legacyBotType ?? channels[0] ?? 'dLink';
        const data: Record<string, string> = {
            "chatId": chatId,
            "toAgent.id": botId,
            "botType": botType,
            "group": isGroup ? "true" : "false",
            "content": text ?? '',
            "relayId": relayId ?? '',
            "relayType": "openClaw"
        }
        // 2026-11-06 渠道选择：只在【任务式目标】或显式写了 ch= 时才携带该字段。
        //
        // 为什么不能「始终携带」：
        //   outbound.sendText 同时承载两种出站——
        //   a) 定时任务公告：to = user:<empId>-<botId>[#sk=...][#ch=...]（2 段，无 botType）
        //   b) 普通对话回复：to = user:<empId>-<botId>-<botType>-<relayId>#<sessionKey>（含 botType）
        //   若对 b) 也发 channels=''，中继会理解成「只投 dLink」，把原有的第三方镜像投递砍掉（回归）。
        // 判别式（按目标段的段数，botType 之后是否还有 relayId）：
        //   2 段 user:<empId>-<botId>                          → 新任务式
        //   3 段 user:<empId>-<botId>-<botType>                → 历史任务式（渠道=该 botType）
        //   4 段 user:<empId>-<botId>-<botType>-<relayId>      → 回复式（普通/异步聊天，保持原逻辑）
        const isReplyStyle = !!(legacyBotType && strArr.length >= 4);
        if (channelsExplicit) {
            data["channels"] = channels.join(',');
        } else if (legacyBotType && !isReplyStyle) {
            // 历史任务：原先只有一个 botType，语义就是「投这个渠道」
            data["channels"] = legacyBotType.toLowerCase() === 'dlink' ? '' : legacyBotType;
        } else if (!isReplyStyle) {
            data["channels"] = channels.join(',');
        }
        // 2026-11-06（石头哥要求）显式区分两类消息，不再让中继靠字段缺失去推断：
        //   任务投递 = 目标段无 botType（2 段）或历史任务式（3 段且第 3 段是 botType）
        //   聊天回复 = 4 段（含 relayId）
        data["msgType"] = isReplyStyle ? 'chat' : 'task';
        // 携带 sessionKey 到服务端，用于下游 Agent 路由
        if (sessionKey) {
            data["toAgent.sessionKey"] = sessionKey;
        }
        let res;
        if (mediaFiles && mediaFiles.length > 0) {
            // 2026-11-03：非 dLink 渠道不支持文本+附件混排，先单独发文本，再单独发附件
            // 2026-11-06：多选渠道后，只要含任一第三方渠道就走两段式；
            // 回复式目标（未携带 channels）回退到 botType 判断
            const hasThirdParty = channels.length > 0
                ? channels.some(c => c.toLowerCase() !== 'dlink')
                : botType !== 'dLink';
            if (hasThirdParty && text && text.trim().length > 0) {
                await this.http.post<string>(AUTO_RELAY_API, { ...data, content: text });
                data['content'] = '';
            }
            res = await this.http.upload<string>(AUTO_RELAY_API, mediaFiles, data);
        } else {
            res = await this.http.post<string>(AUTO_RELAY_API, data);
        }
        if (res) {
            return {
                channel: channelId,
                messageId: res,
                chatId: chatId
            }
        }
        throw new Error(`${channelId} account[${account.accountId}] Sending message failed.`);
    }

    /**
     * 2026-11-28 show_widget：把结构化组件当作一条消息投给 dLink 客户端。
     * 语义：
     *   - 只投客户端（channels 空串 + msgType=chat），不镜像到第三方渠道；
     *   - HTML 随消息体下发并由中继落库，客户端用沙箱 iframe 渲染，历史可回放；
     *   - content 填标题，作为降级文本与客户端搜索关键字。
     * 说明：目标段解析与 autoReply 有重复，这里刻意不抽公共函数——
     * autoReply 的解析交织了 channels/msgType 兼容策略，改动风险高于收益。
     */
    async sendWidget(params: {
        to: string,
        html: string,
        title?: string,
        name?: string,
        height?: number,
        /** 2026-11-28：会话 key 原样传给中继，客户端组件面板按 session_key 检索 */
        sessionKey?: string
    }): Promise<{ channel: string; messageId: string; chatId: string }> {
        const { to: rawTo, html, title, name, height, sessionKey } = params;
        const { channelId, account } = this.ctx;
        const config = account.config;
        if (!config.configured) {
            throw new Error(`${channelId} account[${account.accountId}] not configured`);
        }
        if (!html || html.length === 0) {
            throw new Error(`${channelId} widget html is empty!`);
        }

        // 2026-12-11 修复「生产环境 show_widget 报 RelayBot not found」。
        //
        // to 可能带尾段：dlink:user:<empId>-<botId>[#sk=<sessionKey>][#ch=<ewx,qq,...>]。
        // 定时任务 / 自动化的投递目标就带 #sk=，而这里原来只剥了 channelId 前缀，
        // 于是 botId 变成 "<agentId>#sk=agent:main:dlink:direct:<empId>"，
        // 中继 agentRepository.findById 查不到 → 抛 RelayBot not found。
        // autoReply 早就按 # 切开再解析，sendWidget 漏了这一步，开发环境用干净目标测不出来。
        const cleanTo = rawTo.split("#")[0];
        const target = cleanTo.replace(new RegExp(`^${channelId}:`, "i"), "");
        const isGroup = /^group:/i.test(target);
        const seg = target.replace(/^(group|user):/i, "").split("-");
        const chatId = seg[0];
        const botId = seg[1];
        // 兼容两种目标形态：
        //   2 段 user:<chatId>-<botId>                    → 无 relayId，中继按 agentId 反查
        //   4 段 user:<chatId>-<botId>-<botType>-<relayId> → 回复式，带 relayId
        const legacyBotType = seg.length > 2 && seg[2] && !seg[2].includes(":") ? seg[2] : undefined;
        const relayId = legacyBotType ? seg[3] : seg[2];
        const botType = legacyBotType ?? "dLink";
        if (!chatId || !botId) {
            throw new Error(`${channelId} widget target is invalid: ${rawTo}`);
        }

        const data: Record<string, string> = {
            "chatId": chatId,
            "toAgent.id": botId,
            "botType": botType,
            "group": isGroup ? "true" : "false",
            "content": title ?? "",
            "relayId": relayId ?? "",
            "relayType": "openClaw",
            "msgType": "chat",
            // 空串 = 只投 dLink 客户端，不投任何第三方（组件在第三方无法渲染）
            "channels": "",
            "widget.html": html,
            "widget.title": title ?? "",
            "widget.name": name ?? "",
            "widget.height": String(height ?? 0)
        };
        if (sessionKey && sessionKey.length > 0) {
            // 不传的话中继落库 sessionKey 为空，客户端按会话检索组件会查不到
            data["toAgent.sessionKey"] = sessionKey;
        }
        const res = await this.http.post<string>(AUTO_RELAY_API, data);
        if (res) {
            return { channel: channelId, messageId: res, chatId };
        }
        throw new Error(`${channelId} account[${account.accountId}] Sending widget failed.`);
    }
}