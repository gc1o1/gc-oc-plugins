// External-editor support for sess-notes. No host objects live here: the TUI
// plugin and the tests call the same two functions.
//
// The command comes from $VISUAL, then $EDITOR. The note is written to a
// private temporary Markdown file, the TUI is suspended while the editor runs,
// and the file is read back on a clean exit. An empty file is a valid result:
// it clears the note. The temporary file is always removed and a renderer that
// was suspended is resumed exactly once.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** The configured editor command: $VISUAL first, then $EDITOR. */
export function editorCommand(env = process.env) {
  const visual = typeof env?.VISUAL === "string" ? env.VISUAL.trim() : "";
  if (visual !== "") return visual;
  return typeof env?.EDITOR === "string" ? env.EDITOR.trim() : "";
}

function editorError(message) {
  return new Error(message);
}

/**
 * Split an editor command shell-like: whitespace separates arguments outside
 * quotes, single quotes preserve their contents literally, double quotes allow
 * `\"` and `\\` escapes, and a backslash outside quotes escapes the next
 * character. Empty quoted arguments are preserved. A malformed command throws
 * before any temporary file is created.
 */
function splitCommand(command) {
  const parts = [];
  let current = "";
  let started = false;
  let quote = null;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];

    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
        continue;
      }
      if (char === "\\") {
        const next = command[index + 1];
        if (next === '"' || next === "\\") {
          current += next;
          index += 1;
          continue;
        }
      }
      current += char;
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === "\\") {
      if (index + 1 >= command.length) {
        throw editorError(`Editor command ends with a dangling backslash: ${command}`);
      }
      current += command[index + 1];
      started = true;
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        parts.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }

  if (quote) {
    throw editorError(
      `Unbalanced ${quote === "'" ? "single" : "double"} quote in editor command: ${command}`,
    );
  }
  if (started) parts.push(current);
  return parts;
}

/**
 * Run the configured editor against a temporary Markdown file containing
 * `value`. Returns `{ ok: true, text }` with the exact file contents, or
 * `{ ok: false, code }` where code is "no-editor" or "editor-failed".
 *
 * `spawnImpl`, `env`, `cwd` and `tmpDir` are injectable for tests; production
 * calls use the process defaults.
 */
export async function editText({
  value,
  renderer,
  env = process.env,
  cwd = process.cwd(),
  spawnImpl = spawn,
  tmpDir = os.tmpdir(),
} = {}) {
  const command = editorCommand(env);
  if (command === "") return { ok: false, code: "no-editor" };

  let parts;
  try {
    parts = splitCommand(command);
  } catch (error) {
    return { ok: false, code: "editor-failed", error };
  }
  const executable = parts[0];
  if (!executable) {
    return {
      ok: false,
      code: "editor-failed",
      error: editorError("Editor command has no executable"),
    };
  }
  const editorArgs = parts.slice(1);

  let file = null;
  let suspended = false;
  let outcome = { ok: false, code: "editor-failed", error: editorError("Editor failed") };

  try {
    await mkdir(tmpDir, { recursive: true });
    const bytes = randomBytes(6).toString("hex");
    file = path.join(tmpDir, `sess-notes-${process.pid}-${Date.now()}-${bytes}.md`);
    await writeFile(file, typeof value === "string" ? value : "", { encoding: "utf8", mode: 0o600 });

    if (typeof renderer?.suspend === "function") {
      await renderer.suspend();
      suspended = true;
    }

    const args = [...editorArgs, file];
    const options = {
      cwd,
      stdio: "inherit",
      shell: process.platform === "win32",
    };

    const result = await new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(executable, args, options);
      } catch (error) {
        resolve({ error });
        return;
      }
      if (!child || typeof child.once !== "function") {
        resolve({ error: editorError("Editor did not start") });
        return;
      }
      let settled = false;
      const settle = (next) => {
        if (settled) return;
        settled = true;
        resolve(next);
      };
      child.once("error", (error) => settle({ error }));
      child.once("exit", (code, signal) => {
        if (code === 0) {
          settle({});
        } else {
          settle({
            error: editorError(`Editor exited with ${signal ? `signal ${signal}` : `code ${code}`}`),
          });
        }
      });
    });

    if (result.error) {
      outcome = { ok: false, code: "editor-failed", error: result.error };
    } else {
      outcome = { ok: true, text: await readFile(file, "utf8") };
    }
  } catch (error) {
    outcome = { ok: false, code: "editor-failed", error };
  } finally {
    if (file) {
      await rm(file, { force: true }).catch(() => {});
    }
    if (suspended) {
      try {
        if (typeof renderer?.resume === "function") await renderer.resume();
      } catch {
        // The edit result is more useful than a resume failure.
      }
    }
  }

  return outcome;
}
