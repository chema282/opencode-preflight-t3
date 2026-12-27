import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const packagesDir = path.join(repoRoot, "packages");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css"]);

function walkSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === "dist-overlay" ||
      entry.name === "dist-t3code" ||
      entry.name === ".git"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      results.push(full);
    }
  }
  return results;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("security, Antigravity isolation & visual design audit", () => {
  const sourceFiles = walkSourceFiles(packagesDir);

  it("finds package source files to audit", () => {
    expect(sourceFiles.length).toBeGreaterThan(0);
  });

  it("NEVER reads Antigravity credentials/tokens or makes HTTP calls to Antigravity endpoints", () => {
    const forbiddenAntigravityPatterns: Array<{ label: string; regex: RegExp }> = [
      {
        label: "Antigravity HTTP endpoint",
        regex: /https?:\/\/[^'"`\s]*antigravity/i,
      },
      {
        label: "Reading Antigravity auth/token files",
        regex: /(readFile|readFileSync|createReadStream|openSync)\([^)]*antigravity/i,
      },
      {
        label: "Antigravity token/credential access",
        regex: /antigravity[._-]?(token|credential|secret|auth|cookie|key)/i,
      },
      {
        label: "Reading .t3/userdata/providers/antigravity",
        regex: /\.t3\/userdata\/providers\/antigravity/i,
      },
    ];

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const code = stripComments(fs.readFileSync(file, "utf8"));
      for (const rule of forbiddenAntigravityPatterns) {
        if (rule.regex.test(code)) {
          violations.push(`${path.relative(repoRoot, file)}: ${rule.label}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("NEVER executes SQL referencing credential, env_secret, account, or control_account outside the forbidden-tables guard", () => {
    const sqlWithForbiddenTable =
      /\b(SELECT|FROM|JOIN|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^;'"`\n]{0,120}\b(credential|env_secret|account|control_account|account_state)\b/i;

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const raw = fs.readFileSync(file, "utf8");
      const code = stripComments(raw);
      const lines = code.split(/\r?\n/);

      lines.forEach((line, idx) => {
        if (sqlWithForbiddenTable.test(line)) {
          // Ignore the guard declaration / RegExp definition itself
          if (line.includes("FORBIDDEN_OPENCODE_DB_TABLES")) return;
          violations.push(`${path.relative(repoRoot, file)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it("strictly opens opencode.db with readOnly: true", () => {
    const dbOpenFiles = sourceFiles.filter((file) => {
      const code = stripComments(fs.readFileSync(file, "utf8"));
      return /new\s+DatabaseSync\s*\(/.test(code);
    });

    expect(dbOpenFiles.length).toBeGreaterThan(0);

    for (const file of dbOpenFiles) {
      const code = stripComments(fs.readFileSync(file, "utf8"));
      const matches = code.match(/new\s+DatabaseSync\s*\([\s\S]{0,160}?\)/g) ?? [];
      expect(matches.length).toBeGreaterThan(0);
      for (const call of matches) {
        expect(call).toMatch(/readOnly\s*:\s*true/);
      }
    }
  });

  it("enforces exact DISENO_DEFINITIVO.md tokens, zero green, and zero gradients in preflight.css", () => {
    const cssPath = path.join(
      packagesDir,
      "t3-frontend",
      "src",
      "styles",
      "preflight.css",
    );
    expect(fs.existsSync(cssPath)).toBe(true);

    const css = stripComments(fs.readFileSync(cssPath, "utf8"));

    const ringPath = path.join(
      packagesDir,
      "t3-frontend",
      "src",
      "components",
      "QuotaRing.tsx",
    );
    expect(fs.existsSync(ringPath)).toBe(true);
    const ringCode = stripComments(fs.readFileSync(ringPath, "utf8"));

    // Required design tokens
    expect(css).toMatch(/rgba\(\s*26\s*,\s*27\s*,\s*31\s*,\s*0?\.92\s*\)/);
    expect(css).toContain("28px");
    expect(css.toLowerCase()).toContain("#a8c7fa");
    expect(css.toLowerCase()).toContain("#f2f3f5");
    expect(`${css}\n${ringCode}`.toLowerCase()).toContain("#f28b82");

    // Zero green colors allowed anywhere
    const forbiddenGreens = [
      /\bgreen\b/i,
      /\bemerald\b/i,
      /#00ff/i,
      /#22c55e/i,
      /#34d399/i,
      /#10b981/i,
      /#4ade80/i,
      /#86efac/i,
    ];
    for (const pattern of forbiddenGreens) {
      expect(css).not.toMatch(pattern);
    }

    // Zero decorative gradients allowed
    expect(css).not.toMatch(/linear-gradient/i);
    expect(css).not.toMatch(/radial-gradient/i);
  });
});
