/**
 * heartbeat.ts —— typing 心跳（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 一次 sendChatAction 约 5 秒后失效，所以事件镜像在会话 turn/start 时启动、
 * turn/end 时停止，并每 4 秒刷新一次而不是只在开始时发一次。
 *
 * 状态所有权：heartbeats Map 随迁至本模块；bridge 注入 client（只取
 * sendChatAction），runStop 经 stopAll() 清理。本模块不得 import bridge。
 */
import type { TelegramClientLike } from './client.js'

export interface TypingHeartbeatsDeps {
  /** Telegram client used for sendChatAction（bridge 注入）。 */
  client: Pick<TelegramClientLike, 'sendChatAction'>
}

/**
 * Per-chat typing heartbeat board：heartbeats Map 所有权与 start/stop/stopAll
 * 语义自 bridge 原样迁出，行为不变。
 */
export class TypingHeartbeats {
  private readonly deps: TypingHeartbeatsDeps
  /** chatId → typing heartbeat interval handle */
  private readonly heartbeats = new Map<string, ReturnType<typeof setInterval>>()

  constructor(deps: TypingHeartbeatsDeps) {
    this.deps = deps
  }

  start(chatId: number): void {
    this.stop(chatId)
    const send = (): void => {
      void this.deps.client.sendChatAction(chatId, 'typing').catch(() => {})
    }
    send()
    this.heartbeats.set(String(chatId), setInterval(send, 4000))
  }

  stop(chatId: number): void {
    const h = this.heartbeats.get(String(chatId))
    if (h) {
      clearInterval(h)
      this.heartbeats.delete(String(chatId))
    }
  }

  /** bridge stop() 时清空全部心跳（原 bridge.stopAllHeartbeats）。 */
  stopAll(): void {
    for (const h of this.heartbeats.values()) clearInterval(h)
    this.heartbeats.clear()
  }
}