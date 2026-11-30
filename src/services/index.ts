/**
 * CMD 消息处理器
 * 集成到 duolian 的消息处理流程中
 */

import { announceWaiting } from '../approval-native.js';
import { DLClient } from "../client/dl-client.js";
import { AskAgentReply, ClawServiceOptions, CmdMessage, CmdResponse, ReadlineType } from "./types.js";
import ClawServices from "./services.js";
import { notifyQuestionClosed } from '../client/message.js';
import { SessionSync } from "./session-sync.js";
import { setSessionSync } from "./session-sync-registry.js";
// 2026-09-06 适配 openclaw 2026.9.1：根入口已移除，改从 core 导入
import { PluginLogger } from "openclaw/plugin-sdk/core";

const AGENT_RELAY_MAP: Map<string, string> = new Map();
// 2026-10-13 去重缓存（石头哥需求：更精准控制 + 减少不必要的 MQTT 推送）：
// key=streamId，value=上次推送内容。同一 streamId 内容未变化时不重复推送。
const LAST_PUSHED_CONTENT: Map<string, string> = new Map();
//const BATCH_COUNT = 10;
//const BATCH_TRAJECTORY_MAP: Map<string, Array<any>> = new Map();


/**
 * CMD 消息处理器
 */
export class CmdHandler {
  private readonly dlClient: DLClient;
  private services: ClawServices;
  private readonly sessionSync: SessionSync;
  private isInitialized = false;
  constructor(config: ClawServiceOptions, dlClient: DLClient, logger: PluginLogger) {
    this.dlClient = dlClient;
    // 2026-10-21：终端输出经 MQTT 事件回推客户端（协议级能力，品牌无关）
    this.services = new ClawServices(config, logger, (sessionId, data) => {
      void this.dlClient.publishEventToDLClient({ sessionId, data }, 'onTerminal');
    }, (payload) => {
      // 2026-10-22：用量上报走服务端事件，由中继落库
      // 2026-11-28 媒体生成用量：附加到用量事件（当日累计，中继按 relayId+date+tool 取 max）
      const sessions = (payload as any)?.sessions;
      const mediaUsage = this.services.mediaUsageSnapshot();
      if ((!Array.isArray(sessions) || sessions.length === 0) && mediaUsage.length === 0) return;
      void this.dlClient.publishEventToServer({ ...(payload as any), mediaUsage }, 'onUsage', '1');
    }, (payload) => {
      // 2026-10-29 审批推送：优先走 HTTP（可拿到审批人姓名），失败退回 MQTT 事件
      void announceWaiting(this.dlClient, payload as any);
    }, (sessionKey: string, presetId: string) => this.dlClient.checkPermission(sessionKey, presetId), (sessionKey: string, provider: string, model: string) => this.dlClient.checkModel(sessionKey, provider, model));
    // 2026-11-28 媒体生成计数转发：message.ts 只拿到 dlClient
    this.dlClient.setMediaUsageSink((tool) => this.services.recordMediaGeneration(tool));
    this.sessionSync = new SessionSync(this.services, this.dlClient, logger);
    setSessionSync(this.sessionSync);
  }

  private log(msg: string, type: 'info' | 'warn' | 'error' | 'debug') {
    this.services.log(msg, type);
  }

  /**
   * 初始化处理器
   */
  async initialize(): Promise<boolean> {
    try {
      this.services.on('onTick', (_payload) => {
        //this.dlClient.publishEventToDLClient(payload, 'onTick', '0');
        //this.dlClient.publishEventToServer({ "connected": true }, "onConnectState")
      })

      this.services.on('onHealth', (_payload) => {
        //this.dlClient.publishEventToDLClient(payload, 'onHealth', '0')
      })


      this.services.on('onHeartbeat', (_payload) => {
        this.dlClient.publishEventToServer({ "connected": true }, "onConnectState")
      })


      this.services.on('onHandshaked', (payload) => {
        this.dlClient.publishEventToServer(payload, 'onHandshaked', '0')
        // 2026-10-31 模型目录上报：握手后推一份给中继（失败不影响连接）
        void (async () => {
          try {
            const models = await this.services.exportModelCatalog()
            if (models.length > 0) {
              await this.dlClient.pushModelCatalog({ models })
            }
          } catch {
            // 上报失败不影响握手
          }
        })()
        // 2026-11-04 会话索引同步：首次握手/重连后做全量，并启动 15 分钟对账
        void this.sessionSync.start()
      })

      this.services.on('onAgentReply', (payload) => {
        const message = payload as AskAgentReply;
        if (message.stream === 'lifecycle') {
          if (message.data.phase && message.data.phase === 'start') {
            AGENT_RELAY_MAP.set(message.runId, '');
          } else if (message.data.phase === 'end') {
            const content = AGENT_RELAY_MAP.get(message.runId);
            if (content && content.length > 0) {
              setTimeout(() => this.dlClient.publishEventToServer({
                runId: message.runId,
                sessionKey: message.sessionKey,   //运行的agent SessionKey
                content,
                spawnedBy: message.spawnedBy      //指派任务的agent SessionKey(通过消息协议入站执行agent.ask接口的该值为空)
              }, 'onAgentReply', '0'), 1000);
            }
            AGENT_RELAY_MAP.delete(message.runId);
          }
        } else if (message.stream === 'assistant') {
          if (AGENT_RELAY_MAP.has(message.runId)) {
            if (message.data.text && message.data.text.length > 0) {
              AGENT_RELAY_MAP.set(message.runId, message.data.text)
            }
          }
        }
      })

      // this.services.on('onAgentChat', (payload) => { 这个不需要了，会与onAgentReply上面重复
      //   if (!payload) return;
      //   if (payload.state === 'final') {
      //     setTimeout(() => this.dlClient.publishEventToServer({
      //       runId: payload.runId,
      //       sessionKey: payload.sessionKey,
      //       message: payload.message
      //     }, 'onAgentChat', '0'), 1000);
      //   }
      // });

      this.services.on('onSessionsChanged', (payload) => {
        // 2026-11-04 会话索引同步：只看变更会话，交给 SessionSync 防抖批量回推
        this.sessionSync.observeSnapshot(payload)
        // 2026-08-28 会话变更推送（直接推客户端）：
        // 原方案 publishEventToServer 走服务端 MQTT 转发，但服务端未定义 onSessionsChanged 接收端，事件会丢；
        // 且网关 sessions.changed 是全量快照(payload 大、每条消息都触发)，不宜走服务端转发。
        // 改为 publishEventToDLClient 直接推给 openUserTopics(客户端订阅的 chatTopic 集合，onTick/onHealth 同款通道)，
        // 并精简 payload 只保留会话上下文占用所需字段，避免快照体积。
        if (!payload) {
          return;
        }
        // 精简：丢弃全量快照，只保留客户端显示上下文占用百分比所需字段
        const slimPayload = {
          sessionKey: payload.sessionKey,
          totalTokens: payload.totalTokens,
          contextTokens: payload.contextTokens,
          totalTokensFresh: payload.totalTokensFresh,
          model: payload.model,
        };
        this.dlClient.publishEventToDLClient(slimPayload, 'onSessionsChanged', '0');
      })
      // 2026-11-27 进度卡片变更：直推客户端（同 onSessionsChanged 通道，不落中继）
      this.services.on('onProgressCardChanged', (payload) => {
        if (!payload || !payload.sessionKey) return
        this.dlClient.publishEventToDLClient({
          sessionKey: payload.sessionKey,
          revision: payload.revision ?? null
        }, 'onProgressCard', '0')
      })
      // 2026-11-27 ask_user：问题超时/取消时给客户端补一条「已跳过」提示
      this.services.on('onQuestionResolved', (payload) => {
        const qid = payload && payload.id
        const status = payload && payload.status
        if (!qid || !status) return
        void notifyQuestionClosed(qid, status).catch(() => { })
      })
      this.services.on('onSessionMessage', (payload) => {
        if (!payload) {
          return;
        }
        try {
          const sessionKey = payload.sessionKey;
          const message = payload.message;
          // 2026-10-23：message 可能缺失
          if (!message) {
            return;
          }
          const role = message.role;
          if (role !== 'assistant') {
            return;
          }

          const stopReason = message.stopReason;
          // 2026-10-23：content 可能是字符串（非数组），直接 .map 会 TypeError
          const rawContent = message.content;
          const content: any[] = Array.isArray(rawContent)
            ? rawContent
            : (typeof rawContent === 'string' ? [{ type: 'text', text: rawContent }] : []);
          const result_contents: Array<string> = content.map(item => {
            if (item.type === 'thinking') {
              return item.thinking;
            } else if (item.type === 'text' && stopReason != 'stop') { //stop应该是最终回复了，被免重复推送这里过滤掉(最终回复已在别处处理)
              return item.text
            }
            return ''
          })
          if (result_contents.length > 0) {
            const content = result_contents.join('').trim();
            if (content.length === 0) {
              return;
            }
            // 2026-11-27 控制标记（NO_REPLY 等）不推中间文本气泡
            if (['NO_REPLY', 'HEARTBEAT_OK', 'ANNOUNCE_SKIP', 'REPLY_SKIP'].includes(content.toUpperCase())) {
              return;
            }
            // 2026-10-23：origin 可能为空，直接取 .label 会 TypeError
            const label: string | undefined = payload.origin?.label || undefined;
            if (!label) {
              this.log(`[onSessionMessage] StreamId为空...,onAgentReply回复 >>> ${content}`, 'warn');
              this.dlClient.publishEventToServer({
                sessionKey,
                content,
              }, 'onAgentReply', '0')
              return;
            }
            if (label.includes('_')) {
              const streamId = label.split('_')[1]
              // ⚠️ 2026-10-13 精准化（石头哥需求：更精准控制 + 减少不必要的 MQTT 推送）：
              // 1) 【不在插件侧】按"内容是否含 plan 复选框"拦截 —— kind:'plan' 就是客户端"中间文本气泡"的既定契约，
              //    拦截会连中间回复一起干掉（10-13 实测教训）。任务清单的识别放在【客户端】（严格复选框解析 + 空解析忽略）。
              // 2) 这里只做【去重】：同一 streamId 内容与上次相同则不再推送，去掉无意义的重复 MQTT。
              if (LAST_PUSHED_CONTENT.get(streamId) === content) {
                return;
              }
              if (LAST_PUSHED_CONTENT.size > 200) {
                LAST_PUSHED_CONTENT.clear(); // 简单上限保护，避免 Map 无限增长
              }
              LAST_PUSHED_CONTENT.set(streamId, content);
              // 2026-10-18 修复（石头哥：任务清单里显示成中间文本）：
              // 只有包含复选框行（- [ ] / - [x] / - [/]）的内容才是真正的任务清单；
              // 其余中间文本降级为 block，避免污染客户端的任务清单 store。
              const isTaskList = /(^|\n)\s*[-*]\s*\[[ xX/~%>]*\]\s*\S/.test(content);
              this.dlClient.publishProcessingState({
                streamId,
                content,
                kind: isTaskList ? 'plan' : 'commentary',
                status: 'read'
              })
            }
          }
        } catch (e) {
          this.log(`onSessionMessage 发生错误 >>> ${String(e)}`, 'info')
        }
      })

      this.services.on('onCron', (payload) => {
        const summary = payload.summary;
        if(summary && summary === 'NO_REPLY'){
          this.log('onCron NO_REPLY[静默]', 'info');
          return;
        }
        const action = payload.action;
        if(action === 'finished'){
          this.dlClient.publishEventToServer(payload, 'onCron', '0')
        }
      });

      this.services.on('onShutdown', (_payload) => {
        this.log(`onShutdown >>> `, 'debug')
        //TODO
      });

      this.services.on('onConnectState', (connected) => {
        this.dlClient.publishEventToServer({ "connected": connected }, "onConnectState")
      })

      this.services.on('onError', (error) => {
        this.dlClient.publishEventToServer({ "error": error }, "onError")
      })

      this.services.on('onPairingResult', data => this.dlClient.publishEventToServer(data, 'onPairingResult', '0'))

      await this.services.initialize();
      this.isInitialized = true;
      this.log('CMD 处理器初始化成功!', 'info');
      return true;
    } catch (error) {
      this.log('CMD 处理器初始化失败:' + String(error), 'error');
      this.isInitialized = false;
      return false;
    }
  }

  /**
   * 处理 CMD 消息
   */
  async handleCmdMessage(rawMessage: CmdMessage): Promise<CmdResponse> {
    if (!this.isInitialized || !this.services?.isReady()) {
      this.log('CMD 处理器未初始化，尝试重新初始化...', 'warn');
      const initialized = await this.initialize();
      if (!initialized) {
        return {
          success: false,
          error: 'CMD 处理器未初始化',
          timestamp: Date.now()
        };
      }
    }

    if (rawMessage.params?.message) {
      const logMessage = {
        ...rawMessage,
        params: {
          ...rawMessage.params,
          message: '...'
        }
      }
      this.log(`🔄CMD 指令:${rawMessage.cmd}, params=${JSON.stringify(logMessage)}`, 'info')
    } else {
      this.log(`🔄CMD 指令:${rawMessage.cmd}, params=${JSON.stringify(rawMessage)}`, 'info')
    }
    // 2026-10-21：终端能力仅限团队创建人（owner）。
    // from 是客户端自己的 chat topic：usr_/<empId>/chat，与 ownerEmpId 比对即可。
    if (typeof rawMessage.cmd === 'string' && rawMessage.cmd.startsWith('terminal.')) {
      const owner = this.dlClient.getOwnerEmpId();
      const expected = owner ? `usr_/${owner}/chat` : '';
      if (!owner || rawMessage.from !== expected) {
        this.log(`terminal denied: from=${rawMessage.from}, owner=${owner}`, 'warn');
        return { success: false, error: 'terminal: forbidden (owner only)', timestamp: Date.now() };
      }
    }

    try {
      // 调用服务层处理
      return await this.services!.handleCmdMessage(rawMessage);
    } catch (error) {
      return {
        success: false,
        error: `cmd:[${rawMessage.cmd}]${error instanceof Error ? error.message : '处理失败'}`,
        timestamp: Date.now()
      };
    }
  }

  /**
   * 生成 CMD 响应消息（用于MQTT回复）
   */
  createCmdResponse(response: CmdResponse): any {
    return {
      type: 'cmd_response',
      requestId: response.requestId,
      success: response.success,
      data: response.data,
      error: response.error,
      timestamp: response.timestamp
    };
  }

  /**
   * 清理资源
   */
  cleanup(): void {
    this.services.cleanup();
    this.isInitialized = false;
  }

  /**
   * 检查处理器是否就绪
   */
  isReady(): boolean {
    return this.isInitialized && (this.services?.isReady() || false);
  }
}

/**
 * 创建 CMD 处理器
 */
export function createCmdHandler(config: ClawServiceOptions, dlClient: DLClient, logger: PluginLogger): CmdHandler {
  return new CmdHandler(config, dlClient, logger);
}

