/**
 * The two tiny HTTP routes the Web settings page uses.
 *
 * The settings *form* itself is DSH's own (`plugins.bundle.config` slot writing
 * through `ctx.configForms`), but two facts cannot come from the config
 * document: who the token belongs to (`getMe`) and the people Telegram knows
 * (`getChat`). Both live in the running bridge, so the host half exposes them
 * here.
 *
 * Everything is read-only metadata: the bot token never crosses this boundary.
 * The routes are plain host routes (`/plugins/<package>/settings/...`). Since
 * DSH 0.2 does not session-gate plugin routes, the handlers enforce a narrow
 * same-origin gate themselves (Host allowlist + full origin comparison + a
 * custom request header), project the info payload down to the fields the page
 * actually consumes, and rate-limit the resolve POST. The bot token never
 * appears in any response or log line (M11 redaction).
 *
 * Security model (plan §2.1 / hard constraint 10): the plugin-level gate stops
 * browser cross-site requests and DNS rebinding through arbitrary Host names.
 * It does NOT stop a non-browser client that can reach the port and forges
 * Host/Origin/headers — that is covered by the deployment hard constraints
 * (loopback-only bind, no reverse proxy, host firewall). DSH 0.3 additionally
 * applies the host's own `auth: 'required'` session gate (index.ts always
 * passes it; 0.2 ignores the unknown field).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
/** Where the settings page asks for bot identity, allowlist and known people. */
export declare const SETTINGS_INFO_PATH = "/plugins/dsh-telegram-channel-zh/settings/info";
/** Where the settings page resolves `@username` → numeric id when adding a person. */
export declare const SETTINGS_RESOLVE_PATH = "/plugins/dsh-telegram-channel-zh/settings/resolve";
/**
 * F-1（审查 P2）：resolve 限速的按来源令牌桶。令牌语义与原闭包实现逐字一致
 * （burst/窗口回填、耗尽 false），但桶表改经 boundedSet 按 CACHE_LIMIT 裁剪——
 * 原实现只增不删，海量不同 remoteAddress 的请求可让 Map 无界增长。
 *
 * 每次 allow（含拒绝）都经 boundedSet 把桶刷新到队尾，因此淘汰只命中「最久未
 * 访问」的桶：这种桶闲置超过 windowMs 后本就回满，重建不改变限速行为；持续被
 * 访问的桶始终留在队尾，不会被误淘汰后重置突发额度。导出供直测断言有界性与
 * 回填语义（不经 HTTP）。
 */
export declare function createResolveRateLimiter(burst?: number, windowMs?: number, limit?: number): {
    allow(key: string): boolean;
    readonly size: number;
};
/** Custom request header the settings page sends; the gate accepts it when
 *  neither `Origin` nor `Referer` is present (non-browser same-host clients). */
export declare const SETTINGS_CUSTOM_HEADER = "x-dsh-telegram-settings";
/** What the info route computes (the full bridge view). */
export interface SettingsInfo {
    ok: true;
    running: boolean;
    tokenSet: boolean;
    bot?: {
        id: number;
        username?: string;
        name?: string;
    };
    /** Human-readable reason the token could not be used (bad token, network). */
    error?: string;
    allowAllUsers: boolean;
    users: Array<{
        id: number;
        name?: string;
        username?: string;
        enabled?: boolean;
        bound?: boolean;
    }>;
    people: Array<{
        id: number;
        name?: string;
        username?: string;
        at: number;
    }>;
    bindings: Array<{
        chatId: number;
        sessionId: string;
        label: string;
    }>;
}
/**
 * The projected info payload the route actually serves (H3 response
 * allowlist): `bindings` is dropped entirely (the page never consumes it and
 * it carries sessionId/label), and `people[].at` is trimmed (the page only
 * uses id/name/username). `users[].bound` stays — the page renders the
 * "已绑定" badge from it.
 */
export interface ProjectedSettingsInfo {
    ok: true;
    running: boolean;
    tokenSet: boolean;
    bot?: {
        id: number;
        username?: string;
        name?: string;
    };
    error?: string;
    allowAllUsers: boolean;
    users: Array<{
        id: number;
        name?: string;
        username?: string;
        enabled?: boolean;
        bound?: boolean;
    }>;
    people: Array<{
        id: number;
        name?: string;
        username?: string;
    }>;
}
/** What the resolve route answers for one `@username` / id. */
export interface ResolvedPerson {
    id: number;
    name?: string;
    username?: string;
}
export interface SettingsApiDeps {
    /** Everything the page shows; may fail on its own (a dead token is data, not an error). */
    describe: () => Promise<SettingsInfo>;
    /** Resolve one person the owner typed. */
    resolve: (query: string) => Promise<ResolvedPerson>;
    logger: {
        warn: (message: string) => void;
    };
    /** Exact-string scrubber applied BEFORE the regex fallback (M11): the host
     *  passes `describeFailure`, which replaces the configured/running token. */
    redact?: (message: string) => string;
    /** Explicitly allowed Host names (from `DSH_TELEGRAM_SETTINGS_HOSTS`),
     *  already lowercased. Exact match only, no wildcards. */
    allowedHostNames?: readonly string[];
}
export interface SettingsApiHandlers {
    info: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    resolve: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}
/**
 * Build the route handlers over the plugin's current state.
 * @param deps - state readers owned by the host half.
 * @returns the two `webServer.register` handlers.
 */
export declare function createSettingsApi(deps: SettingsApiDeps): SettingsApiHandlers;
