import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { PRESETS } from "../src/providers/index.ts";
import { TOOLS } from "../src/tools/index.ts";
import { VERSION } from "../src/version.ts";

const repoRoot = path.resolve(import.meta.dir, "..");
const siteDir = path.join(repoRoot, "site");
const rootAssetsDir = path.join(repoRoot, "assets");
const html = readFileSync(path.join(siteDir, "index.html"), "utf8");
const css = readFileSync(path.join(siteDir, "styles.css"), "utf8");
const js = readFileSync(path.join(siteDir, "script.js"), "utf8");
const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
const pagesWorkflow = readFileSync(path.join(repoRoot, ".github/workflows/pages.yml"), "utf8").replace(
  /\r\n/g,
  "\n",
);
const png = readFileSync(path.join(siteDir, "assets/og-image.png"));
const ogSvg = readFileSync(path.join(siteDir, "assets/og-image.svg"), "utf8");
const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { version: string };
const sweReport = JSON.parse(
  readFileSync(
    path.join(
      repoRoot,
      "benchmarks/results/2026-12-27-v0.1.0/swe-bench-lite-subset10/official-report.json",
    ),
    "utf8",
  ),
) as { resolved_instances: number; submitted_instances: number };
const harborReport = JSON.parse(
  readFileSync(
    path.join(
      repoRoot,
      "benchmarks/results/2026-12-27-v0.1.0/terminal-bench-2-subset5-maxsteps100.json",
    ),
    "utf8",
  ),
) as { summary: { harbor_mean_reward: number } };
const localReport = JSON.parse(
  readFileSync(
    path.join(repoRoot, "benchmarks/results/2026-12-27-v0.1.0/local-harness.json"),
    "utf8",
  ),
) as { scenarios: Array<{ timingMs: { median: number } }> };

const decoded = html.replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">");
const normalized = (value: string) => value.replace(/\\\r?\n/g, " ").replace(/\s+/g, " ").trim();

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
  expect(decoded).toContain(`https://github.com/stawan15/kern/releases/tag/v${VERSION}`);
  expect(decoded).toContain("KERN_INSTALL_DIR");
  expect(decoded).toContain("OPENCODE_API_KEY");
  // Visible quick-install, hidden CTA copy source, and README command stay in sync.
  const visible = decoded.match(/<code id="install-command">([\s\S]*?)<\/code>/)?.[1]?.trim();
  const hidden = decoded.match(/<code id="cta-command"[^>]*>([\s\S]*?)<\/code>/)?.[1]?.trim();
  // GitHub Actions checks out with CRLF on Windows, so allow either line ending.
  const readmeQuick = readme.match(/### Quick install[\s\S]*?```sh\r?\n([\s\S]*?)```/)?.[1]?.trim();
  expect(visible).toBeTruthy();
  expect(hidden).toBe(visible);
  expect(readmeQuick).toBeTruthy();
  expect(normalized(visible ?? "")).toBe(normalized(readmeQuick ?? ""));
});

test("landing page is self-contained and makes no third-party runtime requests", () => {
  expect(html).not.toMatch(/<script[^>]+src=["']https?:/i);
  // Only one canonical <link> may carry an absolute URL; no external styles,
  // fonts, preloads or icon links.
  const externalLinkTags = [...html.matchAll(/<link\b[^>]*>/gi)]
    .map((match) => match[0])
    .filter((tag) => /\bhref\s*=\s*["']https?:/i.test(tag));
  expect(externalLinkTags).toHaveLength(1);
  expect(externalLinkTags[0]).toMatch(/\brel\s*=\s*["']canonical["']/i);
  expect(externalLinkTags[0]).toMatch(
    /\bhref\s*=\s*["']https:\/\/stawan15\.github\.io\/kern\/["']/i,
  );
  expect(html).not.toMatch(/<iframe\b/i);
  expect(html).not.toMatch(/\bsrc=["']https?:/i);
  expect(html).not.toMatch(/@import\s+url\(/i);
  expect(css).not.toMatch(/url\(\s*["']?https?:/i);
  expect(css).not.toMatch(/@font-face/i);
  expect(js).not.toMatch(/\b(fetch|XMLHttpRequest|sendBeacon)\b/);
  expect(html).not.toMatch(/google-analytics|googletagmanager|plausible|segment\.|hotjar|facebook\.net/i);
  expect(html).not.toMatch(/plus opt-in quota|never written to disk/i);
  expect(html).toContain("--auto-update");
  expect(html).toContain("--update");
  expect(html).toContain("--brain");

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
  // Root README lockups stay in sync with the site brand assets.
  for (const file of ["logo.svg", "logo-mark.svg"]) {
    expect(readFileSync(path.join(rootAssetsDir, file), "utf8")).toBe(
      readFileSync(path.join(siteDir, "assets", file), "utf8"),
    );
  }
  for (const file of ["logo.png", "logo-mark.png"]) {
    expect(statSync(path.join(rootAssetsDir, file)).size).toBeGreaterThan(1_000);
  }
  expect(statSync(path.join(siteDir, "assets/og-image.png")).size).toBeGreaterThan(10_000);

  expect(html).not.toMatch(/href\s*=\s*https?:/i);
  const externalLinks = [...html.matchAll(/href\s*=\s*(["'])(https?:\/\/[^"']+)\1/gi)].map(
    (match) => match[2]!,
  );
  expect(externalLinks.length).toBeGreaterThan(5);
  const isAllowedUrl = (value: string): boolean => {
    try {
      const url = new URL(value);
      if (url.origin === "https://stawan15.github.io") return url.pathname === "/kern/";
      if (url.origin === "https://raw.githubusercontent.com") {
        return url.pathname.startsWith("/stawan15/kern/");
      }
      if (url.origin === "https://github.com") {
        return url.pathname === "/stawan15/kern" || url.pathname.startsWith("/stawan15/kern/");
      }
      return false;
    } catch {
      return false;
    }
  };
  for (const link of externalLinks) expect(isAllowedUrl(link)).toBe(true);
});

test("GitHub Pages workflow deploys only site/ from main with least privilege", () => {
  expect(existsSync(path.join(siteDir, ".nojekyll"))).toBe(true);
  expect(pagesWorkflow).toContain("branches: [main]");
  expect(pagesWorkflow).toContain("if: github.ref == 'refs/heads/main'");
  expect(pagesWorkflow).toContain("cancel-in-progress: false");
  const jobSection = pagesWorkflow.slice(pagesWorkflow.indexOf("jobs:"));
  expect(jobSection).toMatch(
    /permissions:\n\s+contents: read\n\s+pages: write\n\s+id-token: write/,
  );
  expect(pagesWorkflow).toMatch(/actions\/configure-pages@v5\n\s+with:\n\s+enablement: true/);
  expect(pagesWorkflow).toContain("path: site");
  expect(pagesWorkflow).toContain("actions/deploy-pages@v4");
  expect(pagesWorkflow).not.toContain("pull_request");
});

test("landing page includes accessibility and responsive safeguards", () => {
  expect(html).toContain('class="skip-link" href="#main"');
  expect(html).toContain('aria-label="Main navigation"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('aria-live="polite"');
  expect(html).toContain('alt=""');
  expect(html).toContain('<main id="main" tabindex="-1">');
  expect(html).toContain('aria-labelledby="hero-stats-title"');
  expect(css).toContain(":focus-visible");
  expect(css).toContain("prefers-reduced-motion");
  expect(css).toContain("@media (max-width: 620px)");
  expect(css).toContain("@media (max-width: 860px)");
  expect(css).toContain("min-width: 0");
  expect(js).toContain("navigator.clipboard");
  expect(js).toContain("execCommand(\"copy\")");
  expect(js).toContain("aria-expanded");
  expect(js).toContain("Escape");
  expect(css).toContain("prefers-reduced-motion: reduce");
  expect(css).toContain(".cursor");
  expect(html).toContain("<noscript>");
  // No-JS fallback hides inert copy controls and spaces wrapped nav links.
  expect(html).toContain("[data-copy] { display: none !important; }");
  expect(html).toContain("gap: 4px 16px;");
  // Copy status live regions stay in the accessibility tree when empty.
  expect(css).not.toMatch(/\.copy-status:empty\s*\{[^}]*display:\s*none/);
  expect(css).toContain(".copy-status:empty");
  // Sticky header offset for anchors and skip targets.
  expect(css).toContain("scroll-padding-top: calc(var(--header-height) + 16px)");
  expect(css).not.toContain("scroll-margin-top");
});

test("landing page metadata, assets and references are internally consistent", () => {
  expect(html).toContain('property="og:image:width" content="1200"');
  expect(html).toContain('property="og:image:height" content="630"');
  expect(html).toContain('property="og:image:alt"');
  expect(html).toContain('rel="canonical" href="https://stawan15.github.io/kern/"');
  expect(html).toContain('property="og:url" content="https://stawan15.github.io/kern/"');
  expect(html).toContain('name="twitter:image:alt"');
  expect(html).toContain("https://raw.githubusercontent.com/stawan15/kern/main/site/assets/og-image.png");

  // PNG signature + IHDR dimensions.
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  expect(png.readUInt32BE(16)).toBe(1200);
  expect(png.readUInt32BE(20)).toBe(630);

  // Every inline SVG <use> target exists and every <img> has alt text.
  const symbolIds = new Set([...html.matchAll(/<symbol id="([^"]+)"/g)].map((m) => m[1]!));
  const useIds = [...html.matchAll(/<use href="#([^"]+)"/g)].map((m) => m[1]!);
  expect(useIds.length).toBeGreaterThan(5);
  for (const id of useIds) expect(symbolIds.has(id)).toBe(true);
  for (const tag of html.match(/<img\b[^>]*>/g) ?? []) {
    expect(tag).toMatch(/\balt="/);
  }

  // IDs are unique, and every new-tab link announces it to screen readers.
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
  expect(new Set(ids).size).toBe(ids.length);
  for (const anchor of html.match(/<a\b[^>]*target="_blank"[^>]*>[\s\S]*?<\/a>/g) ?? []) {
    expect(anchor).toContain("opens in a new tab");
  }

  // OG SVG is also declared at the social-card dimensions.
  expect(ogSvg).toMatch(/<svg[^>]*width="1200"[^>]*height="630"/);

  // Copy buttons point at existing targets, have labels and per-card status regions.
  const copyButtons = [...html.matchAll(/<button\b[^>]*data-copy="#([^"]+)"[^>]*>/g)];
  expect(copyButtons.length).toBe(5);
  for (const button of copyButtons) {
    expect(ids).toContain(button[1]!);
    expect(button[0]).toContain("data-copy-success=");
  }
  expect(html).toContain('aria-label="Copy install command"');
  expect([...html.matchAll(/data-copy-status/g)].length).toBe(5);
  expect([...html.matchAll(/data-copy-success="/g)].length).toBe(5);
  // Hero copy button and its live status share the .hero-copy container, and
  // script resolves the status from that container (not the sibling install hint).
  const heroCopy = html.slice(
    html.indexOf('<div class="hero-copy">'),
    html.indexOf('<div class="hero-visual">'),
  );
  expect(heroCopy).toContain('data-copy="#cta-command"');
  expect(heroCopy).toContain("data-copy-status");
  expect(js).toContain('.closest(".hero-copy, .code-card, .cta-card")');
});

test("landing page claims stay in sync with Kern sources and benchmark artifacts", () => {
  expect(packageJson.version).toBe(VERSION);
  expect(html).toContain(`v${VERSION}`);
  expect(html).toContain(`https://github.com/stawan15/kern/releases/tag/v${VERSION}`);

  const presets = Object.keys(PRESETS).filter((name) => name !== "custom");
  expect(presets.length).toBe(19);
  for (const name of presets) {
    expect(html).toContain(`<li>${name}</li>`);
  }

  const toolNames = TOOLS.map((tool) => tool.definition.name);
  for (const name of ["read", "write", "edit", "bash", "grep", "glob"]) {
    expect(toolNames).toContain(name);
    expect(html).toContain(`<code>${name}</code>`);
  }
  expect(toolNames).toContain("question");

  expect(decoded).toContain(
    `${sweReport.resolved_instances}<span>/${sweReport.submitted_instances}</span>`,
  );
  expect(decoded).toContain(`${harborReport.summary.harbor_mean_reward.toFixed(2)}<span> mean</span>`);
  const medians = localReport.scenarios.map((scenario) => scenario.timingMs.median);
  const minMedian = Math.min(...medians);
  const maxMedian = Math.max(...medians);
  expect(decoded).toContain(`${minMedian}–${maxMedian}<span> ms</span>`);
  const expectedVersion = `v${VERSION}`;
  const htmlWithoutBenchmarkPaths = html.replace(
    /benchmarks\/results\/\d{4}-\d{2}-\d{2}-v\d+\.\d+\.\d+/g,
    "benchmarks/results/...",
  );
  const htmlVersions = [...htmlWithoutBenchmarkPaths.matchAll(/\bv\d+\.\d+\.\d+\b/g)].map(
    (match) => match[0],
  );
  expect(htmlVersions.length).toBeGreaterThan(0);
  for (const version of htmlVersions) expect(version).toBe(expectedVersion);
  const ogVersions = [...ogSvg.matchAll(/\bv\d+\.\d+\.\d+\b/g)].map((match) => match[0]);
  expect(ogVersions.length).toBeGreaterThan(0);
  for (const version of ogVersions) expect(version).toBe(expectedVersion);
});
