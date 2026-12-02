/**
 * Open a visible terminal running one shell script, per platform. Linux terminals disagree on how to pass a
 * command (`-e` vs `--` vs `-x` vs bare args), so each known emulator gets its own argv shape; the first one on
 * PATH wins. Windows and macOS keep their existing launchers in provider-instances.ts.
 */
export interface LinuxTerminalPlan { bin: string; args: string[] }

const LINUX_TERMINALS: { name: string; argv: (script: string) => string[] }[] = [
  { name: "x-terminal-emulator", argv: (s) => ["-e", "sh", "-c", s] }, // Debian/Ubuntu alternatives wrapper
  { name: "gnome-terminal", argv: (s) => ["--", "sh", "-c", s] },       // `-e` is deprecated and takes one string
  { name: "kgx", argv: (s) => ["--", "sh", "-c", s] },                  // GNOME Console
  { name: "konsole", argv: (s) => ["-e", "sh", "-c", s] },
  { name: "xfce4-terminal", argv: (s) => ["-x", "sh", "-c", s] },
  { name: "alacritty", argv: (s) => ["-e", "sh", "-c", s] },
  { name: "kitty", argv: (s) => ["sh", "-c", s] },
  { name: "wezterm", argv: (s) => ["start", "--", "sh", "-c", s] },
  { name: "foot", argv: (s) => ["sh", "-c", s] },
  { name: "xterm", argv: (s) => ["-e", "sh", "-c", s] },
];

export function linuxTerminalPlan(script: string, which: (name: string) => string | undefined): LinuxTerminalPlan | undefined {
  for (const t of LINUX_TERMINALS) {
    const bin = which(t.name);
    if (bin) return { bin, args: t.argv(script) };
  }
  return undefined;
}
