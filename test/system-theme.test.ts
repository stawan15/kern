import { expect, test } from "bun:test";
import {
  buildProbeEnv,
  detectSystemAppearance,
  parseAppleInterfaceStyle,
  parseGtkColorScheme,
  parseGtkTheme,
  parseWindowsTheme,
  resolveGsettingsCommand,
  type SystemThemeRunner,
} from "../src/terminal/system-theme.ts";
import { resolveCliStartupTheme } from "../src/cli.ts";

test("system appearance parsers handle macOS, Windows and GTK outputs", () => {
  expect(parseAppleInterfaceStyle("Dark\n")).toBe("dark");
  expect(parseAppleInterfaceStyle("dark")).toBe("dark");
  expect(parseAppleInterfaceStyle("")).toBe("light");
  expect(parseAppleInterfaceStyle(null)).toBe("light");

  expect(
    parseWindowsTheme(
      "HKEY_CURRENT_USER\\...\\Personalize\r\n    AppsUseLightTheme    REG_DWORD    0x0\r\n",
    ),
  ).toBe("dark");
  expect(parseWindowsTheme("AppsUseLightTheme    REG_DWORD    0x1")).toBe("light");
  expect(parseWindowsTheme("unexpected")).toBe("dark");
  expect(parseWindowsTheme(null)).toBe("dark");

  expect(parseGtkColorScheme("'prefer-dark'")).toBe("dark");
  expect(parseGtkColorScheme("'prefer-light'")).toBe("light");
  expect(parseGtkColorScheme("'default'")).toBeNull();
  expect(parseGtkColorScheme(null)).toBeNull();

  expect(parseGtkTheme("'Yaru-dark'")).toBe("dark");
  expect(parseGtkTheme("'Default-dark'")).toBe("dark");
  expect(parseGtkTheme("'Adwaita'")).toBe("light");
  expect(parseGtkTheme("'Yaru'")).toBe("light");
  expect(parseGtkTheme("'default'")).toBe("light");
  expect(parseGtkTheme("''")).toBeNull();
  expect(parseGtkTheme(null)).toBeNull();
});

test("detectSystemAppearance probes platform commands with sanitized env and fallbacks", () => {
  const calls: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
  const runner =
    (output: string | null): SystemThemeRunner =>
    (command, args, env) => {
      calls.push({ command, args, env });
      return output;
    };

  expect(detectSystemAppearance({}, "darwin", runner("Dark\n"))).toBe("dark");
  expect(calls.at(-1)?.command).toBe("/usr/bin/defaults");
  expect(calls.at(-1)?.args).toEqual(["read", "-g", "AppleInterfaceStyle"]);
  expect(detectSystemAppearance({}, "darwin", runner(null))).toBe("light");

  expect(
    detectSystemAppearance({}, "win32", runner("AppsUseLightTheme    REG_DWORD    0x0")),
  ).toBe("dark");
  expect(calls.at(-1)?.command.toLowerCase()).toContain("system32");
  expect(calls.at(-1)?.command.toLowerCase()).toContain("reg.exe");
  expect(
    detectSystemAppearance({}, "win32", runner("AppsUseLightTheme    REG_DWORD    0x1")),
  ).toBe("light");

  expect(detectSystemAppearance({}, "linux", runner("'prefer-dark'"))).toBe("dark");
  expect(calls.at(-1)?.command).toMatch(/(^|\/)gsettings$/);
  expect(detectSystemAppearance({}, "linux", runner("'prefer-light'"))).toBe("light");
  // Typical GNOME light: color-scheme 'default', gtk-theme 'Adwaita' -> light.
  const linuxSequence: SystemThemeRunner = (command, args, env) => {
    calls.push({ command, args, env });
    if (args.at(-1) === "color-scheme") return "'default'";
    if (args.at(-1) === "gtk-theme") return "'Adwaita'";
    return null;
  };
  expect(detectSystemAppearance({}, "linux", linuxSequence)).toBe("light");
  const linuxDarkTheme: SystemThemeRunner = (command, args, env) => {
    calls.push({ command, args, env });
    if (args.at(-1) === "color-scheme") return "'default'";
    if (args.at(-1) === "gtk-theme") return "'Yaru-dark'";
    return null;
  };
  expect(detectSystemAppearance({}, "linux", linuxDarkTheme)).toBe("dark");
  // Probes unavailable fall back to COLORFGBG/default.
  expect(detectSystemAppearance({ COLORFGBG: "15;0" }, "linux", () => null)).toBe("dark");
  expect(detectSystemAppearance({ COLORFGBG: "0;7" }, "linux", () => null)).toBe("light");
  expect(detectSystemAppearance({ COLORFGBG: "0;15" }, "freebsd", () => null)).toBe("light");
  expect(detectSystemAppearance({ COLORFGBG: "0;8" }, "freebsd", () => null)).toBe("dark");
  expect(detectSystemAppearance({ COLORFGBG: "0;99" }, "freebsd", () => null)).toBe("dark");
  expect(detectSystemAppearance({}, "freebsd", () => null)).toBe("dark");

  // Probe env never carries provider or unrelated secrets.
  const sensitiveEnv = {
    OPENAI_API_KEY: "sk-secret",
    KERN_API_KEY: "kern-secret",
    KERN_BRAIN_PIN: "1234",
    HOME: "/Users/me",
    PATH: "/custom/bin:/usr/bin",
    LANG: "en_US.UTF-8",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus",
  };
  detectSystemAppearance(sensitiveEnv, "darwin", runner("Dark"));
  const probeEnv = calls.at(-1)?.env ?? {};
  expect(probeEnv).not.toHaveProperty("OPENAI_API_KEY");
  expect(probeEnv).not.toHaveProperty("KERN_API_KEY");
  expect(probeEnv).not.toHaveProperty("KERN_BRAIN_PIN");
  expect(probeEnv.HOME).toBe("/Users/me");
  expect(probeEnv.PATH).toBe("/custom/bin:/usr/bin");
  expect(probeEnv.LANG).toBe("en_US.UTF-8");

  expect(buildProbeEnv({ OPENAI_API_KEY: "x", HOME: "/h" }, "darwin")).toEqual({
    HOME: "/h",
    PATH: "/usr/bin:/bin",
  });

  expect(resolveGsettingsCommand((candidate) => candidate === "/usr/bin/gsettings")).toBe(
    "/usr/bin/gsettings",
  );
  expect(
    resolveGsettingsCommand((candidate) => candidate === "/run/current-system/sw/bin/gsettings"),
  ).toBe("/run/current-system/sw/bin/gsettings");
  expect(resolveGsettingsCommand((candidate) => candidate === "/usr/local/bin/gsettings")).toBe(
    "/usr/local/bin/gsettings",
  );
  expect(resolveGsettingsCommand(() => false)).toBe("gsettings");

  // Custom SystemRoot redirects the Windows probe to reg.exe under that root.
  detectSystemAppearance(
    { SystemRoot: "D:\\Win" },
    "win32",
    (command, args, env) => {
      calls.push({ command, args, env });
      return "AppsUseLightTheme    REG_DWORD    0x1";
    },
  );
  expect(calls.at(-1)?.command).toBe("D:\\Win\\System32\\reg.exe");
});

test("KERN_SYSTEM_THEME overrides automatic detection", () => {
  expect(detectSystemAppearance({ KERN_SYSTEM_THEME: "light" }, "darwin", () => "Dark")).toBe(
    "light",
  );
  expect(detectSystemAppearance({ KERN_SYSTEM_THEME: " dark " }, "darwin", () => null)).toBe(
    "dark",
  );
  expect(detectSystemAppearance({ KERN_APPEARANCE: "light" }, "darwin", () => "Dark")).toBe(
    "dark",
  );
  expect(detectSystemAppearance({ KERN_SYSTEM_THEME: "sepia" }, "darwin", () => "Dark")).toBe(
    "dark",
  );
});

test("CLI startup theme skips OS probes for headless and uncolored non-TUI runs", () => {
  const calls: string[] = [];
  const detect = ((env: Record<string, string | undefined>, platform: string) => {
    calls.push(`${String(env.KERN_SYSTEM_THEME)}:${platform}`);
    return env.KERN_SYSTEM_THEME === "light" ? "light" : "dark";
  }) as typeof detectSystemAppearance;

  expect(resolveCliStartupTheme({ choice: "auto", headless: true, env: {}, colored: true }, detect)).toBe(
    "pink-night",
  );
  expect(calls).toEqual([]);
  expect(
    resolveCliStartupTheme({ choice: "auto", wantsTui: false, colored: false, env: {} }, detect),
  ).toBe("pink-night");
  expect(calls).toEqual([]);
  // Explicit KERN_SYSTEM_THEME in a plain REPL still resolves without spawning.
  expect(
    resolveCliStartupTheme(
      { choice: "auto", wantsTui: false, colored: false, env: { KERN_SYSTEM_THEME: "light" } },
      detect,
    ),
  ).toBe("sky-day");
  expect(calls).toHaveLength(1);
  expect(
    resolveCliStartupTheme(
      { choice: "auto", wantsTui: true, colored: false, env: { KERN_SYSTEM_THEME: "light" } },
      detect,
    ),
  ).toBe("sky-day");
  expect(resolveCliStartupTheme({ choice: "sky-day", wantsTui: true, env: {} }, detect)).toBe(
    "sky-day",
  );
  expect(resolveCliStartupTheme({ choice: "minimal", wantsTui: true, env: {} }, detect)).toBe(
    "minimal",
  );
  expect(calls).toHaveLength(2);
});
