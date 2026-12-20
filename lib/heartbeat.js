/**
 * Per-chat typing heartbeat board：heartbeats Map 所有权与 start/stop/stopAll
 * 语义自 bridge 原样迁出，行为不变。
 */
export class TypingHeartbeats {
    deps;
    /** chatId → typing heartbeat interval handle */
    heartbeats = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    start(chatId) {
        this.stop(chatId);
        const send = () => {
            void this.deps.client.sendChatAction(chatId, 'typing').catch(() => { });
        };
        send();
        this.heartbeats.set(String(chatId), setInterval(send, 4000));
    }
    stop(chatId) {
        const h = this.heartbeats.get(String(chatId));
        if (h) {
            clearInterval(h);
            this.heartbeats.delete(String(chatId));
        }
    }
    /** bridge stop() 时清空全部心跳（原 bridge.stopAllHeartbeats）。 */
    stopAll() {
        for (const h of this.heartbeats.values())
            clearInterval(h);
        this.heartbeats.clear();
    }
}
