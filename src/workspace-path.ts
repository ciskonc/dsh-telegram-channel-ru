/**
 * workspace-path.ts —— /newproject 路径校验纯函数（Track R 阶段 3，迁自 bridge.ts）。
 *
 * M3：/newproject 参数与 pendingProject 文本输入都经此校验；宿主 workspaceRegistry
 * 仍是最终把关（符号链接、尾部空格/点、Windows 保留设备名等不在此判定）。
 * 纯函数、无状态、不依赖 bridge / 宿主服务；bridge 经 re-export 保持公共导出键
 * 集合不变（index.ts `export * from './bridge.js'`，tests/bridge.test.ts 直接从
 * bridge 导入这两个函数）。本模块不得 import bridge。
 */
import { statSync } from 'node:fs'
import { posix, win32 } from 'node:path'

/** 路径校验结果：ok=true 通过；ok=false 时 detail 为拒绝原因。 */
export type WorkspacePathCheck = { ok: true } | { ok: false; detail: string }

/** normalize 后路径长度上限（UTF-16 字符）。 */
const MAX_WORKSPACE_PATH_LENGTH = 4096

/** NUL 与控制字符（\u0000-\u001f 及 \u007f）。 */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

/** 独立 `..` 段：同时按 `/` 与 `\` 分段判定（前后须为分隔符或字符串边界）。 */
const DOTDOT_SEGMENT_RE = /(^|[/\\])\.\.([/\\]|$)/

/** Windows 盘符绝对路径（`C:\` 或 `C:/`）。 */
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/

/**
 * M3：/newproject 路径的语法预检（最终把关仍由宿主 workspaceRegistry 负责，符号链接、
 * 尾部空格/点、Windows 保留设备名等不在此判定）。拒绝：空、NUL/控制字符、非绝对路径、
 * `..` 段、根路径、normalize 后超长。绝对路径判定：POSIX `^/`、Windows 盘符
 * `^[A-Za-z]:[\\/]`、UNC `^\\\\`；normalize 按路径形态选 win32/posix 实现。
 */
export function validateWorkspacePathSyntax(raw: string): WorkspacePathCheck {
  const text = raw.trim()
  if (text.length === 0) return { ok: false, detail: '路径不能为空' }
  if (CONTROL_CHARS_RE.test(text)) {
    return { ok: false, detail: '路径不能包含 NUL 或控制字符' }
  }
  const isUnc = text.startsWith('\\\\')
  const isWindowsDrive = WINDOWS_DRIVE_RE.test(text)
  const isPosix = text.startsWith('/')
  if (!isUnc && !isWindowsDrive && !isPosix) {
    return { ok: false, detail: '路径必须是绝对路径（以 /、盘符如 C:\\ 或 \\\\ 开头）' }
  }
  if (DOTDOT_SEGMENT_RE.test(text)) {
    return { ok: false, detail: '路径不能包含 .. 目录段' }
  }
  const useWin32 = isUnc || isWindowsDrive
  const normalized = useWin32 ? win32.normalize(text) : posix.normalize(text)
  if (isWindowsDrive) {
    if (/^[A-Za-z]:\\$/.test(normalized)) {
      return { ok: false, detail: '路径不能是盘符根目录（如 C:\\）' }
    }
  } else if (isUnc) {
    const parts = normalized.split('\\').filter((p) => p.length > 0)
    if (parts.length <= 2) {
      return { ok: false, detail: '路径不能是 UNC 共享根（\\\\server\\share）' }
    }
  } else if (normalized.replace(/\/+$/, '') === '') {
    return { ok: false, detail: '路径不能是根目录 /' }
  }
  if (normalized.length > MAX_WORKSPACE_PATH_LENGTH) {
    return { ok: false, detail: `路径过长（normalize 后上限 ${MAX_WORKSPACE_PATH_LENGTH} 字符）` }
  }
  return { ok: true }
}

/**
 * M3：目录存在性预检（statSync + isDirectory，try/catch 兜底）。只拦截明显不存在
 * 或不是目录的路径；最终把关仍由宿主 workspaceRegistry.create 负责。
 */
export function checkWorkspaceDir(p: string): WorkspacePathCheck {
  try {
    const stats = statSync(p)
    if (!stats.isDirectory()) return { ok: false, detail: `路径存在但不是目录：${p}` }
    return { ok: true }
  } catch {
    return { ok: false, detail: `目录不存在或无法访问：${p}` }
  }
}