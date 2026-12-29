export type ThemeName = "minimal" | "pink-night" | "sky-day";
export type ThemeChoice = "auto" | ThemeName;
export type SystemAppearance = "dark" | "light";

export const THEME_NAMES: readonly ThemeName[] = ["pink-night", "sky-day", "minimal"];
export const THEME_CHOICES: readonly ThemeChoice[] = ["auto", ...THEME_NAMES];
export const DEFAULT_THEME: ThemeName = "pink-night";
export const DEFAULT_THEME_CHOICE: ThemeChoice = "auto";

export function isThemeChoice(value: string): value is ThemeChoice {
  return (THEME_CHOICES as readonly string[]).includes(value);
}

/** Resolves the auto theme choice from OS appearance (dark -> pink-night, light -> sky-day). */
export function resolveThemeChoice(choice: ThemeChoice, appearance: SystemAppearance): ThemeName {
  if (choice !== "auto") return choice;
  return appearance === "light" ? "sky-day" : "pink-night";
}

export interface Style {
  enabled: boolean;
  truecolor: boolean;
  theme: ThemeName;
  setTheme(theme: ThemeName): void;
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
  info(s: string): string;
  diffAdded(s: string): string;
  diffRemoved(s: string): string;
  /** Paints a full rendered frame line with the theme foreground/background. */
  paintLine(line: string): string;
  /** Renders one square pixel cell using upper/lower half blocks. */
  pixel(top: Rgb | undefined, bottom: Rgb | undefined): string;
}

export type Rgb = readonly [number, number, number];

interface ThemeDef {
  label: string;
  background?: Rgb;
  foreground?: Rgb;
  fallback: {
    brand: string;
    accent: string;
    ok: string;
    warn: string;
    err: string;
    muted: string;
    border: string;
    info: string;
  };
  palette: {
    brand: Rgb;
    accent: Rgb;
    ok: Rgb;
    warn: Rgb;
    err: Rgb;
    muted: Rgb;
    border: Rgb;
    info: Rgb;
  };
  diffAddedBg?: Rgb;
  diffAddedFg?: Rgb;
  diffRemovedBg?: Rgb;
  diffRemovedFg?: Rgb;
}

const THEMES: Record<ThemeName, ThemeDef> = {
  minimal: {
    label: "SAGE · MINIMAL",
    fallback: {
      brand: "36",
      accent: "94",
      ok: "32",
      warn: "33",
      err: "31",
      muted: "2",
      border: "2",
      info: "34",
    },
    palette: {
      brand: [148, 196, 176],
      accent: [170, 190, 198],
      ok: [148, 196, 160],
      warn: [210, 188, 132],
      err: [218, 142, 142],
      muted: [130, 138, 144],
      border: [72, 80, 86],
      info: [120, 152, 190],
    },
  },
  "pink-night": {
    label: "SAKURA · NIGHT",
    background: [21, 15, 24],
    foreground: [239, 222, 232],
    fallback: {
      brand: "95",
      accent: "95",
      ok: "92",
      warn: "93",
      err: "91",
      muted: "90",
      border: "35",
      info: "94",
    },
    palette: {
      brand: [255, 121, 188],
      accent: [255, 185, 220],
      ok: [126, 226, 176],
      warn: [255, 206, 128],
      err: [255, 122, 148],
      muted: [163, 142, 166],
      border: [96, 64, 98],
      info: [105, 155, 255],
    },
    diffAddedBg: [27, 58, 43],
    diffAddedFg: [161, 235, 192],
    diffRemovedBg: [64, 31, 44],
    diffRemovedFg: [255, 170, 188],
  },
  "sky-day": {
    label: "SAKURA · DAY",
    background: [249, 249, 253],
    foreground: [45, 55, 78],
    fallback: {
      brand: "34",
      accent: "94",
      ok: "32",
      warn: "33",
      err: "31",
      muted: "90",
      border: "37",
      info: "34",
    },
    palette: {
      brand: [45, 94, 197],
      accent: [93, 132, 214],
      ok: [46, 139, 87],
      warn: [190, 120, 25],
      err: [196, 58, 88],
      muted: [123, 132, 155],
      border: [196, 207, 229],
      info: [73, 121, 209],
    },
    diffAddedBg: [223, 244, 232],
    diffAddedFg: [26, 112, 66],
    diffRemovedBg: [251, 226, 233],
    diffRemovedFg: [163, 45, 75],
  },
};

export function isThemeName(value: string): value is ThemeName {
  return (THEME_NAMES as readonly string[]).includes(value);
}

/** Accepts canonical explicit names and a few convenient aliases. */
export function parseThemeName(value: string): ThemeName | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (isThemeName(normalized)) return normalized;
  switch (normalized) {
    case "pink":
    case "night":
    case "sakura":
    case "sakura-night":
    case "pink_night":
      return "pink-night";
    case "sky":
    case "day":
    case "light":
    case "sakura-day":
    case "sky_day":
      return "sky-day";
    case "sage":
    case "plain":
      return "minimal";
    default:
      return null;
  }
}

/** Accepts explicit themes plus auto/system for following OS appearance. */
export function parseThemeChoice(value: string): ThemeChoice | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "auto" || normalized === "system" || normalized === "auto-detect") {
    return "auto";
  }
  return parseThemeName(value);
}

export function themeLabel(theme: ThemeName): string {
  return THEMES[theme].label;
}

/** Current top-level palette colors for theme-aware art. */
export function themeColors(theme: ThemeName): { brand: Rgb; accent: Rgb; info: Rgb } {
  const palette = THEMES[theme].palette;
  return { brand: palette.brand, accent: palette.accent, info: palette.info };
}

export function themeHasBackground(theme: ThemeName): boolean {
  return THEMES[theme].background !== undefined;
}

function rgbCode(rgb: Rgb, background = false): string {
  return `${background ? 48 : 38};2;${rgb[0]};${rgb[1]};${rgb[2]}`;
}

export function createStyle(
  enabled: boolean,
  truecolor = false,
  initialTheme: ThemeName = "minimal",
): Style {
  let currentTheme: ThemeName = initialTheme;
  const current = () => THEMES[currentTheme];
  const wrap = (code: string, s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  const color = (
    fallbackKey: keyof ThemeDef["fallback"],
    paletteKey: keyof ThemeDef["palette"],
  ) => {
    return (s: string) => {
      const theme = current();
      const code = truecolor ? rgbCode(theme.palette[paletteKey]) : theme.fallback[fallbackKey];
      return wrap(code, s);
    };
  };
  const diffColor = (
    bgKey: "diffAddedBg" | "diffRemovedBg",
    fgKey: "diffAddedFg" | "diffRemovedFg",
    fallback: string,
  ) => {
    return (s: string) => {
      const theme = current();
      const bg = theme[bgKey];
      const fg = theme[fgKey];
      if (truecolor && bg && fg) {
        return wrap(`${rgbCode(fg)};${rgbCode(bg, true)}`, s);
      }
      return wrap(fallback, s);
    };
  };
  return {
    enabled,
    truecolor,
    get theme() {
      return currentTheme;
    },
    setTheme(theme: ThemeName) {
      currentTheme = theme;
    },
    bold: (s) => wrap("1", s),
    dim: (s) => wrap("2", s),
    underline: (s) => wrap("4", s),
    red: (s) => wrap("31", s),
    green: (s) => wrap("32", s),
    yellow: (s) => wrap("33", s),
    cyan: (s) => wrap("36", s),
    blue: (s) => wrap("34", s),
    brand: color("brand", "brand"),
    accent: color("accent", "accent"),
    ok: color("ok", "ok"),
    warn: color("warn", "warn"),
    err: color("err", "err"),
    muted: color("muted", "muted"),
    border: color("border", "border"),
    info: color("info", "info"),
    diffAdded: diffColor("diffAddedBg", "diffAddedFg", "42;30"),
    diffRemoved: diffColor("diffRemovedBg", "diffRemovedFg", "41;97"),
    paintLine(line: string) {
      const theme = current();
      if (!enabled || !truecolor || !theme.background || !theme.foreground) return line;
      const open = `\x1b[${rgbCode(theme.foreground)};${rgbCode(theme.background, true)}m`;
      return `${open}${line.replace(/\x1b\[0m/g, `\x1b[0m${open}`)}`;
    },
    pixel(top: Rgb | undefined, bottom: Rgb | undefined) {
      if (!top && !bottom) return " ";
      if (!enabled) return "█";
      if (!truecolor) return top || bottom ? "█" : " ";
      const theme = current();
      const empty = theme.background ?? [0, 0, 0];
      if (top && bottom) {
        if (top[0] === bottom[0] && top[1] === bottom[1] && top[2] === bottom[2]) {
          return wrap(rgbCode(top), "█");
        }
        return wrap(`${rgbCode(top)};${rgbCode(bottom, true)}`, "▀");
      }
      if (top) return wrap(`${rgbCode(top)};${rgbCode(empty, true)}`, "▀");
      return wrap(`${rgbCode(bottom!)};${rgbCode(empty, true)}`, "▄");
    },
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
  return ["iterm.app", "wezterm", "ghostty", "vscode", "warpterminal"].includes(program);
}
