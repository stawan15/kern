import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const siteDir = path.resolve(import.meta.dir, "..", "site");
const html = readFileSync(path.join(siteDir, "index.html"), "utf8");
const css = readFileSync(path.join(siteDir, "styles.css"), "utf8");
const js = readFileSync(path.join(siteDir, "script.js"), "utf8");

const decoded = html.replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">");

test("landing page contains the required sections and local navigation targets", () => {
  expect(html).toContain('<html lang="en">');
  expect(html).toContain('name="viewport"');
  expect(html).toContain("<title>Kern — a small, clean coding harness for the terminal</title>");
  expect(html).toContain('rel="icon"');

  for (const id of ["main", "features", "workflow", "benchmarks", "install", "top"]) {
    expect(html).toContain(`id="${id}"`);
  }
  const fragmentLinks = [...html.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]!);
  expect(fragmentLinks.length).toBeGreaterThan(5);
  for (const target of fragmentLinks) {
    expect(html).toContain(`id="${target}"`);
  }
});

test("landing page install command is safe, complete and targets the public release", () => {
  expect(decoded).toContain("https://raw.githubusercontent.com/stawan15/kern/main/scripts/install.sh");
  expect(decoded).toContain('script=$(mktemp "${TMPDIR:-/tmp}/kern-install.XXXXXX") || exit 1');
  expect(decoded).toContain("trap 'rm -f \"$script\"' EXIT HUP INT TERM");
  expect(decoded).toContain('-o "$script" && sh "$script"');
  expect(decoded).toContain("https://github.com/stawan15/kern/releases/tag/v0.1.0");
  expect(decoded).toContain("KERN_INSTALL_DIR");
  expect(decoded).toContain("OPENCODE_API_KEY");
  // Visible quick-install and CTA copy source must stay in sync.
  const visible = decoded.match(/<code id="install-command">([\s\S]*?)<\/code>/)?.[1]?.trim();
  const hidden = decoded.match(/<code id="cta-command"[^>]*>([\s\S]*?)<\/code>/)?.[1]?.trim();
  expect(visible).toBeTruthy();
  expect(hidden).toBe(visible);
});

test("landing page is self-contained and makes no third-party runtime requests", () => {
  expect(html).not.toMatch(/<script[^>]+src=["']https?:/i);
  expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["'][^>]+href=["']https?:/i);
  expect(html).not.toMatch(/@import\s+url\(/i);
  expect(css).not.toMatch(/url\(\s*["']?https?:/i);
  expect(js).not.toMatch(/\b(fetch|XMLHttpRequest|sendBeacon)\b/);
  expect(html).not.toMatch(/google-analytics|googletagmanager|plausible|segment\.|hotjar|facebook\.net/i);

  const localRefs = [
    ...[...html.matchAll(/(?:href|src)="(\.\/[^"#?]+)"/g)].map((match) => match[1]!),
  ];
  expect(localRefs.length).toBeGreaterThan(0);
  for (const ref of localRefs) {
    expect(existsSync(path.join(siteDir, ref))).toBe(true);
  }
  for (const file of ["assets/logo.svg", "assets/logo-mark.svg", "assets/og-image.svg", "assets/og-image.png"]) {
    expect(existsSync(path.join(siteDir, file))).toBe(true);
  }
  expect(statSync(path.join(siteDir, "assets/og-image.png")).size).toBeGreaterThan(10_000);

  const externalLinks = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((match) => match[1]!);
  for (const link of externalLinks) {
    expect(
      link.startsWith("https://github.com/stawan15/kern") ||
        link.startsWith("https://raw.githubusercontent.com/stawan15/kern/"),
    ).toBe(true);
  }
});

test("landing page includes accessibility and responsive safeguards", () => {
  expect(html).toContain('class="skip-link" href="#main"');
  expect(html).toContain('aria-label="Main navigation"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('aria-live="polite"');
  expect(html).toContain('alt=""');
  expect(css).toContain(":focus-visible");
  expect(css).toContain("prefers-reduced-motion");
  expect(css).toContain("@media (max-width: 620px)");
  expect(css).toContain("@media (max-width: 860px)");
  expect(css).toContain("min-width: 0");
  expect(js).toContain("navigator.clipboard");
  expect(js).toContain("execCommand(\"copy\")");
  expect(js).toContain("aria-expanded");
  expect(js).toContain("Escape");
});
