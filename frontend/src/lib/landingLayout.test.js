import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const currentDir = dirname(fileURLToPath(import.meta.url));
const appSource = readFileSync(resolve(currentDir, "../App.jsx"), "utf8");
const styles = readFileSync(resolve(currentDir, "../styles.css"), "utf8");

function luminance(hex) {
  const [r, g, b] = hex.slice(1).match(/../g).map((channel) => {
    const srgb = parseInt(channel, 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(first, second) {
  const levels = [luminance(first), luminance(second)];
  return (Math.max(...levels) + 0.05) / (Math.min(...levels) + 0.05);
}

describe("landing page layout guardrails", () => {
  it("keeps the unauthenticated hero constrained and two-column on desktop", () => {
    expect(styles).toMatch(
      /\.landing-hero\s*\{[^}]*width:\s*min\(100%,\s*1240px\);/s,
    );
    expect(styles).toMatch(
      /\.landing-hero\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*minmax\(280px,\s*410px\);/s,
    );
    expect(styles).toMatch(/\.landing-copy\s*\{[^}]*z-index:\s*1;/s);
    expect(styles).toMatch(/\.landing-card-stack\s*\{[^}]*z-index:\s*1;/s);
  });

  it("uses the matching purple primary accent in MUI and CSS for each mode", () => {
    for (const [mode, accent] of [["dark", "#c79aff"], ["light", "#6927a9"]]) {
      expect(appSource).toMatch(new RegExp(`const ${mode}Primary = \\{\\s+main: "${accent}"`));
      expect(appSource).toContain(`primary: ${mode}Primary`);
      expect(styles).toContain(`--brand-accent: ${accent};`);
    }
    for (const [accent, surface, ink] of [
      ["#c79aff", "#15101f", "#190b29"],
      ["#6927a9", "#f4f5f9", "#ffffff"],
    ]) {
      expect(contrast(accent, surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(accent, ink)).toBeGreaterThanOrEqual(4.5);
    }
    expect(appSource).not.toContain('main: "#06c8ff"');
  });
});
