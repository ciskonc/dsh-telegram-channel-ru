export function isAuthorized(opts: {
  allowAllUsers: boolean
  allowedUserIds: number[]
  userId?: number
}): boolean {
  // M10: validate the identity FIRST. An anonymous message (no `from`, a
  // non-finite id, or a non-positive id) is refused even when allowAllUsers is
  // on — that flag widens the allowlist, it does not waive the identity check.
  if (opts.userId === undefined || !Number.isFinite(opts.userId) || opts.userId <= 0) return false
  if (opts.allowAllUsers) return true
  return opts.allowedUserIds.includes(opts.userId)
}
