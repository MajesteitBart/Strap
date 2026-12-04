type TtyStream = { isTTY?: boolean };

/**
 * True when a browser opened by this process would not reach the user: an SSH
 * session without a forwarded display, or Linux and other Unix systems with no
 * X11 or Wayland display. WSL opens the Windows browser, so it counts as having one.
 */
export function isHeadlessEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const hasDisplay = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  const overSsh = Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
  if (overSsh) return !hasDisplay;
  if (platform === "win32" || platform === "darwin") return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return false;
  return !hasDisplay;
}

/**
 * Commands may start an interactive sign-in only when a person is at the
 * terminal. Agents and scripts run without a TTY and get a clear error instead.
 */
export function isInteractiveTerminal(
  stdin: TtyStream = process.stdin,
  stdout: TtyStream = process.stdout,
): boolean {
  return Boolean(stdin.isTTY && stdout.isTTY);
}
