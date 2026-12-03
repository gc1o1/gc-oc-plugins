import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markdownToTex } from "../src/markdown-tex.js";
import { resolveToolchain } from "../src/toolchain.js";

test("real pdflatex renders long tables and escaped, wrapped code", (t) => {
  const pdf = resolveToolchain({}, { env: process.env }).pdf;
  if (pdf.name !== "pdflatex") return t.skip("pdflatex not available");
  const dir = mkdtempSync(join(tmpdir(), "latex-format-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state") };
  const rows = Array.from({ length: 90 }, (_, i) => `| row ${i} | Words to wrap in this much longer table cell | $x_${i}$ |`).join("\n");
  const source = `| Name | Description | Value |\n| --- | --- | ---: |\n${rows}\n\n> | A | B |\n> | --- | --- |\n> | 1 | 2 |\n\n\`\`\`text\n  & % _ \\end{verbatim}\n${"longcode".repeat(30)}\n\`\`\`\n`;
  const { tex } = markdownToTex(source);
  writeFileSync(join(dir, "main.tex"), tex);
  for (let pass = 0; pass < 2; pass++) {
    const result = spawnSync(pdf.executable, ["-interaction=nonstopmode", "-halt-on-error", "-no-shell-escape", "main.tex"], {
      cwd: dir, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.doesNotMatch(result.stdout, /Overfull \\hbox/, "ordinary long code and table content should wrap");
  }
  assert.equal(readFileSync(join(dir, "main.pdf")).subarray(0, 5).toString(), "%PDF-");
});

test("real pdflatex renders session-style Unicode diagrams and arrows", (t) => {
  const pdf = resolveToolchain({}, { env: process.env }).pdf;
  if (pdf.name !== "pdflatex") return t.skip("pdflatex not available");
  const dir = mkdtempSync(join(tmpdir(), "latex-unicode-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state") };
  const source = "# User\n\nMove ← ↑ → ↓ and select ▲ ▼ ► ◄. The change is −27 and α is small.\n\nSeed noise: seed₁ − seed₂ ≈ 0.0125; “quoted” – ranges … and 5–50× the gap • ☃.\n\n# Assistant\n\n```text\n┌──┐\n├──┤\n│  │\n└──┘ ▼\n```\n\n$A → B$ and $−α × β ≤ ∞$.\n\n± × ÷ Γ Δ Θ Λ Ξ Π Σ Υ Φ Ψ Ω α β γ δ ε ζ η θ ι κ λ μ ν ξ π ρ ς σ τ υ φ χ ψ ω ∀ ∂ ∃ ∇ ∈ ∉ ∏ ∑ ∙ √ ∞ ≈ ≠ ≤ ≥";
  writeFileSync(join(dir, "main.tex"), markdownToTex(source).tex);
  const result = spawnSync(pdf.executable, ["-interaction=nonstopmode", "-halt-on-error", "-no-shell-escape", "main.tex"], {
    cwd: dir, env, encoding: "utf8", timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.doesNotMatch(result.stdout, /Missing character:/);
  assert.equal(readFileSync(join(dir, "main.pdf")).subarray(0, 5).toString(), "%PDF-");
});
