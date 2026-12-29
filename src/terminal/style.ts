export interface Style {
  enabled: boolean;
  truecolor: boolean;
  bold(s: string): string;
  dim(s: string): string;
  underline(s: string): string;
  red(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
  cyan(s: string): string;
  blue(s: string): string;
  brand(s: string): string;
  accent(s: string): string;
  ok(s: string): string;
  warn(s: string): string;
  err(s: string): string;
  muted(s: string): string;
  border(s: string): string;
  diffAdded(s: string): string;
  diffRemoved(s: string): string;
}

export type Rgb = readonly [number, number, number];

const PALETTE = {
  brand: [148, 196, 176],
  accent: [170, 190, 198],
  ok: [148, 196, 160],
  warn: [210, 188, 132],
  err: [218, 142, 142],
  muted: [130, 138, 144],
  border: [72, 80, 86],
} as const satisfies Record<string, Rgb>;

export function createStyle(enabled: boolean, truecolor = false): Style {
  const wrap = (code: string, s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  const color = (fallback: string, key: keyof typeof PALETTE) => {
    const rgb = PALETTE[key];
    const code = truecolor ? `38;2;${rgb[0]};${rgb[1]};${rgb[2]}` : fallback;
    return (s: string) => wrap(code, s);
  };
  return {
    enabled,
    truecolor,
    bold: (s) => wrap("1", s),
    dim: (s) => wrap("2", s),
    underline: (s) => wrap("4", s),
    red: (s) => wrap("31", s),
    green: (s) => wrap("32", s),
    yellow: (s) => wrap("33", s),
    cyan: (s) => wrap("36", s),
    blue: (s) => wrap("34", s),
    brand: color("36", "brand"),
    accent: color("94", "accent"),
    ok: color("32", "ok"),
    warn: color("33", "warn"),
    err: color("31", "err"),
    muted: color("2", "muted"),
    border: color("2", "border"),
    diffAdded: (s) => wrap("42;30", s),
    diffRemoved: (s) => wrap("41;97", s),
  };
}

export function colorEnabled(
  env: Record<string, string | undefined> = process.env,
  stream: { isTTY?: boolean } = process.stdout,
): boolean {
  if (env.NO_COLOR !== undefined) return false;
  if (env.TERM === "dumb") return false;
  return Boolean(stream.isTTY);
}

export function truecolorEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.NO_COLOR !== undefined || env.TERM === "dumb") return false;
  const colorterm = env.COLORTERM?.toLowerCase() ?? "";
  if (colorterm.includes("truecolor") || colorterm.includes("24bit")) return true;
  if (env.WT_SESSION) return true;
  const program = env.TERM_PROGRAM?.toLowerCase() ?? "";
  if (["iterm.app", "wezterm", "ghostty", "vscode", "warpterminal", "foot", "alacritty", "kitty"].includes(program)) {
    return true;
  }
  const term = env.TERM?.toLowerCase() ?? "";
  return (
    term === "foot" ||
    term === "xterm-foot" ||
    term === "alacritty" ||
    term === "xterm-ghostty" ||
    term === "xterm-kitty" ||
    term.endsWith("-kitty")
  );
}
