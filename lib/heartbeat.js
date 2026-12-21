import { convKey } from './topic-key.js';
/**
 * Per-conversation typing heartbeat board（阶段 2 话题化）：heartbeats Map
 * 以 convKey 为键，start/stop/stopAll 语义自 bridge 迁出。同 chatId 的不同
 * 话题各跑各的心跳，互不顶掉；typing 落在正确话题内。
 */
export class TypingHeartbeats {
    deps;
    /** convKey → typing heartbeat interval handle */
    heartbeats = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    start(ref) {
        this.stop(ref);
        const send = () => {
            void this.deps.client.sendChatAction(ref.chatId, 'typing', ref.threadId).catch(() => { });
        };
        send();
        this.heartbeats.set(convKey(ref.chatId, ref.threadId), setInterval(send, 4000));
    }
    stop(ref) {
        const key = convKey(ref.chatId, ref.threadId);
        const h = this.heartbeats.get(key);
        if (h) {
            clearInterval(h);
            this.heartbeats.delete(key);
        }
    }
    /** bridge stop() 时清空全部心跳（原 bridge.stopAllHeartbeats）。 */
    stopAll() {
        for (const h of this.heartbeats.values())
            clearInterval(h);
        this.heartbeats.clear();
    }
}
