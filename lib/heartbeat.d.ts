/**
 * heartbeat.ts —— typing 心跳（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 一次 sendChatAction 约 5 秒后失效，所以事件镜像在会话 turn/start 时启动、
 * turn/end 时停止，并每 4 秒刷新一次而不是只在开始时发一次。
 *
 * 状态所有权：heartbeats Map 随迁至本模块；bridge 注入 client（只取
 * sendChatAction），runStop 经 stopAll() 清理。本模块不得 import bridge。
 */
import type { TelegramClientLike } from './client.js';
import { type ChatRef } from './topic-key.js';
export interface TypingHeartbeatsDeps {
    /** Telegram client used for sendChatAction（bridge 注入）。 */
    client: Pick<TelegramClientLike, 'sendChatAction'>;
}
/**
 * Per-conversation typing heartbeat board（阶段 2 话题化）：heartbeats Map
 * 以 convKey 为键，start/stop/stopAll 语义自 bridge 迁出。同 chatId 的不同
 * 话题各跑各的心跳，互不顶掉；typing 落在正确话题内。
 */
export declare class TypingHeartbeats {
    private readonly deps;
    /** convKey → typing heartbeat interval handle */
    private readonly heartbeats;
    constructor(deps: TypingHeartbeatsDeps);
    start(ref: ChatRef): void;
    stop(ref: ChatRef): void;
    /** bridge stop() 时清空全部心跳（原 bridge.stopAllHeartbeats）。 */
    stopAll(): void;
}
