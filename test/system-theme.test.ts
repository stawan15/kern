import { expect, test } from "bun:test";
import {
  detectSystemAppearance,
  parseAppleInterfaceStyle,
  parseGtkTheme,
  parseWindowsTheme,
  type SystemThemeRunner,
} from "../src/terminal/system-theme.ts";

test("system appearance parsers handle macOS, Windows and GTK outputs", () => {
  expect(parseAppleInterfaceStyle("Dark\n")).toBe("dark");
  expect(parseAppleInterfaceStyle("dark")).toBe("dark");
  expect(parseAppleInterfaceStyle("")).toBe("light");
  expect(parseAppleInterfaceStyle(null)).toBe("light");

  expect(parseWindowsTheme("HKEY_CURRENT_USER\\...\\Personalize\r\n    AppsUseLightTheme    REG_DWORD    0x0\r\n")).toBe("dark");
  expect(parseWindowsTheme("AppsUseLightTheme    REG_DWORD    0x1")).toBe("light");
  expect(parseWindowsTheme("unexpected")).toBe("dark");
  expect(parseWindowsTheme(null)).toBe("dark");

  expect(parseGtkTheme("'prefer-dark'")).toBe("dark");
  expect(parseGtkTheme("'prefer-light'")).toBe("light");
  expect(parseGtkTheme("'Yaru-dark'")).toBe("dark");
  expect(parseGtkTheme("'Adwaita'")).toBeNull();
  expect(parseGtkTheme("'default'")).toBeNull();
  expect(parseGtkTheme(null)).toBeNull();
});

test("detectSystemAppearance probes platform commands with safe fallbacks", () => {
  const calls: string[] = [];
  const runner =
    (output: string | null): SystemThemeRunner =>
    (command, args) => {
      calls.push(`${command} ${args.join(" ")}`);
      return output;
    };

  expect(detectSystemAppearance({}, "darwin", runner("Dark\n"))).toBe("dark");
  expect(calls.at(-1)).toContain("defaults read -g AppleInterfaceStyle");
  expect(detectSystemAppearance({}, "darwin", runner(null))).toBe("light");

  expect(
    detectSystemAppearance({}, "win32", runner("AppsUseLightTheme    REG_DWORD    0x0")),
  ).toBe("dark");
  expect(
    detectSystemAppearance({}, "win32", runner("AppsUseLightTheme    REG_DWORD    0x1")),
  ).toBe("light");

  expect(detectSystemAppearance({}, "linux", runner("'prefer-dark'"))).toBe("dark");
  expect(detectSystemAppearance({}, "linux", runner("'prefer-light'"))).toBe("light");
  expect(detectSystemAppearance({}, "linux", runner("'Adwaita'"))).toBe("dark");
  expect(detectSystemAppearance({ COLORFGBG: "15;0" }, "freebsd", runner(null))).toBe("dark");
  expect(detectSystemAppearance({ COLORFGBG: "0;15" }, "freebsd", runner(null))).toBe("light");
  expect(detectSystemAppearance({}, "freebsd", () => null)).toBe("dark");
});

test("KERN_SYSTEM_THEME overrides automatic detection", () => {
  expect(detectSystemAppearance({ KERN_SYSTEM_THEME: "light" }, "darwin", () => "Dark")).toBe(
    "light",
  );
  expect(detectSystemAppearance({ KERN_SYSTEM_THEME: " dark " }, "darwin", () => null)).toBe(
    "dark",
  );
  expect(detectSystemAppearance({ KERN_APPEARANCE: "light" }, "darwin", () => "Dark")).toBe(
    "light",
  );
  expect(detectSystemAppearance({ KERN_SYSTEM_THEME: "sepia" }, "darwin", () => "Dark")).toBe(
    "dark",
  );
});
