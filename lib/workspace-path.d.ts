/** 路径校验结果：ok=true 通过；ok=false 时 detail 为拒绝原因。 */
export type WorkspacePathCheck = {
    ok: true;
} | {
    ok: false;
    detail: string;
};
/**
 * M3：/newproject 路径的语法预检（最终把关仍由宿主 workspaceRegistry 负责，符号链接、
 * 尾部空格/点、Windows 保留设备名等不在此判定）。拒绝：空、NUL/控制字符、非绝对路径、
 * `..` 段、根路径、normalize 后超长。绝对路径判定：POSIX `^/`、Windows 盘符
 * `^[A-Za-z]:[\\/]`、UNC `^\\\\`；normalize 按路径形态选 win32/posix 实现。
 */
export declare function validateWorkspacePathSyntax(raw: string): WorkspacePathCheck;
/**
 * M3：目录存在性预检（statSync + isDirectory，try/catch 兜底）。只拦截明显不存在
 * 或不是目录的路径；最终把关仍由宿主 workspaceRegistry.create 负责。
 */
export declare function checkWorkspaceDir(p: string): WorkspacePathCheck;
