import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const script = fileURLToPath(new URL("../check-deps.sh", import.meta.url));
const posix = { skip: process.platform === "win32" };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "latex-check-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const tool = (name, body = "#!/bin/sh\nexit 0\n") => {
    const path = join(bin, name);
    writeFileSync(path, body);
    chmodSync(path, 0o755);
    return path;
  };
  // Keep the fixture hermetic: only the fake tools are on PATH.
  tool("uname", "#!/bin/sh\necho Linux\n");
  tool("id", "#!/bin/sh\necho 0\n");
  tool("apt-get", [
    "#!/bin/sh",
    "echo \"fake apt-get $*\"",
    "dir=${0%/*}",
    "for arg in \"$@\"; do",
    "  case \"$arg\" in",
    "    texlive-*) printf '#!/bin/sh\\n' > \"$dir/pdflatex\"; /bin/chmod +x \"$dir/pdflatex\" ;;",
    "    poppler-utils) printf '#!/bin/sh\\n' > \"$dir/pdftoppm\"; /bin/chmod +x \"$dir/pdftoppm\" ;;",
    "  esac",
    "done",
    "",
  ].join("\n"));
  const env = { PATH: bin, HOME: root };
  const run = (...args) => spawnSync("/bin/bash", [script, ...args], { env, encoding: "utf8" });
  return { root, bin, tool, run };
}

test("reports missing tools with the platform install command", posix, (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /pdf  MISSING none of pdflatex/);
  assert.match(result.stdout, /png  MISSING none of pdftoppm/);
  assert.match(result.stdout, /sudo apt-get install -y texlive-latex-base texlive-latex-recommended/);
  assert.match(result.stdout, /sudo apt-get install -y poppler-utils/);
});

test("reports success when a TeX engine and rasterizer are present", posix, (t) => {
  const f = fixture(t);
  f.tool("pdflatex");
  f.tool("pdftoppm");
  const result = f.run();
  assert.equal(result.status, 0);
  assert.match(result.stdout, /pdf  ok      pdflatex/);
  assert.match(result.stdout, /png  ok      pdftoppm/);
  assert.match(result.stdout, /all required external tools are available/);
});

test("latexmk alone is not enough because it invokes pdflatex", posix, (t) => {
  const f = fixture(t);
  f.tool("latexmk");
  f.tool("pdftoppm");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /pdf  MISSING/);
  assert.match(result.stdout, /latexmk also needs pdflatex on PATH/);
});

test("--install delegates to the detected package manager and rechecks", posix, (t) => {
  const f = fixture(t);
  const result = f.run("--install");
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /fake apt-get install -y texlive-latex-base texlive-latex-recommended/);
  assert.match(result.stdout, /fake apt-get install -y poppler-utils/);
  assert.match(result.stdout, /after installation/);
  assert.match(result.stdout, /all required external tools are available/);
});

test("rejects unknown options", posix, (t) => {
  const f = fixture(t);
  const result = f.run("--bogus");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown option/);
});
