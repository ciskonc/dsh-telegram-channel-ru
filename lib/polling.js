/**
 * 长轮询循环运行器。一个 bridge 实例对应一个 runner；signal 由 bridge 的
 * pollAbort 提供，run() 期间所有等待都可被该 signal 打断。
 */
export class PollLoopRunner {
    deps;
    constructor(deps) {
        this.deps = deps;
    }
    /**
     * 主循环：取 updates → 逐条 processUpdate → 推进 offset。
     * H2：单条 update 失败经 onPoison 记日志后继续，offset 仍推进（Telegram 不会
     * 重复投递同一条）；外层错误经 onError 记日志并按 1s/2s/…/10s 退避 sleep。
     */
    async run(signal) {
        let errorCount = 0;
        while (this.deps.shouldRun()) {
            try {
                const updates = await this.deps.client.getUpdates(this.deps.getOffset(), signal);
                if (!this.deps.shouldRun())
                    break;
                errorCount = 0;
                if (updates.length === 0) {
                    await this.interruptibleDelay(50, signal);
                    continue;
                }
                for (const update of updates) {
                    if (!this.deps.shouldRun())
                        break;
                    try {
                        await this.deps.processUpdate(update);
                    }
                    catch (err) {
                        // One poisoned update must not block every later message: log it and
                        // keep going. The offset still advances, so Telegram does not redeliver
                        // the same update forever (which used to freeze the whole bot).
                        this.deps.onPoison(err, update);
                    }
                    this.deps.setOffset(update.update_id + 1);
                }
            }
            catch (err) {
                if (!this.deps.shouldRun())
                    break;
                errorCount += 1;
                this.deps.onError(err);
                await this.interruptibleSleep(Math.min(1000 * errorCount, 10_000), signal);
            }
        }
    }
    /** 可被 abort 打断的短等待（空 update 之间的节流）。 */
    interruptibleDelay(ms, signal) {
        if (signal?.aborted || !this.deps.shouldRun())
            return Promise.resolve();
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                resolve();
            }, { once: true });
        });
    }
    /** 可被 abort 打断的退避等待（用注入的 sleep，测试可替身）。 */
    async interruptibleSleep(ms, signal) {
        if (signal?.aborted || !this.deps.shouldRun())
            return;
        await Promise.race([
            this.deps.sleep(ms),
            new Promise((resolve) => {
                if (signal?.aborted) {
                    resolve();
                    return;
                }
                signal?.addEventListener('abort', () => resolve(), { once: true });
            }),
        ]);
    }
}
