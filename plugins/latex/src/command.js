import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

const VARIABLES = Object.freeze({
  tex: "LATEX_TEX", pdf: "LATEX_PDF", outdir: "LATEX_OUTDIR",
  jobname: "LATEX_JOBNAME", dpi: "LATEX_DPI",
  outPattern: "LATEX_OUT_PATTERN", outPrefix: "LATEX_OUT_PREFIX",
});
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const safeString = (value) => typeof value === "string" && !value.includes("\0");

/** Execute one explicit command; mode selection and scratch-directory creation belong to the caller. */
export function runCommand(options) {
  if (!plainObject(options)) throw new TypeError("command options must be an object");
  const command = own(options, "command");
  const stage = own(options, "stage");
  const cwd = own(options, "cwd");
  const timeoutMs = own(options, "timeoutMs");
  const maxOutputBytes = own(options, "maxOutputBytes") ?? 65536;
  const inputValues = own(options, "values") ?? {};
  const baseEnv = own(options, "env") ?? process.env;
  if (!safeString(stage) || !stage.trim() || stage.length > 128) throw new TypeError("stage must be a nonempty string of at most 128 characters");
  if (!safeString(cwd) || !isAbsolute(cwd)) throw new TypeError("cwd must be an absolute scratch directory path");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new TypeError("timeoutMs must be an integer between 1 and 2147483647");
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 0 || maxOutputBytes > 1048576) throw new TypeError("maxOutputBytes must be an integer between 0 and 1048576");
  if (!plainObject(inputValues) || !plainObject(baseEnv)) throw new TypeError("values and env must be objects");
  const values = Object.create(null);
  for (const key of Object.getOwnPropertyNames(inputValues)) {
    const value = inputValues[key];
    if (!Object.hasOwn(VARIABLES, key)) throw new TypeError(`unknown placeholder: ${key}`);
    if (!(safeString(value) || (key === "dpi" && typeof value === "number" && Number.isFinite(value)))) throw new TypeError(`invalid placeholder: ${key}`);
    values[key] = value;
  }
  const env = Object.create(null);
  const reservedEnv = new Set(Object.values(VARIABLES));
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!safeString(key) || !key || key.includes("=") || !safeString(value)) throw new TypeError(`invalid environment entry: ${key}`);
    if (reservedEnv.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  for (const [key, name] of Object.entries(VARIABLES)) {
    const value = own(values, key);
    // Never leak stale inherited placeholder values when a value is omitted.
    env[name] = value === undefined ? "" : String(value);
  }

  let executable, args, shell;
  if (typeof command === "string") {
    if (!safeString(command) || !command.trim() || ["auto", "none"].includes(command.trim())) throw new TypeError("command must be explicit, not auto or none");
    // Shell strings are trusted program text; user data must go through env.
    if (Array.from(command.matchAll(PLACEHOLDER)).some((m) => Object.hasOwn(VARIABLES, m[1]))) throw new TypeError("shell commands must use LATEX_* environment variables, not placeholders");
    executable = command; args = []; shell = true;
  } else if (Array.isArray(command) && command.length && Array.from({ length: command.length }, (_, index) => Object.hasOwn(command, index) && safeString(command[index])).every(Boolean)) {
    // Empty arguments are valid for programs; only the executable itself must be nonempty.
    if (command.length === 1 && ["auto", "none"].includes(command[0].trim())) throw new TypeError("command must be explicit, not auto or none");
    const expanded = command.map((item) => item.replace(PLACEHOLDER, (_, key) => {
      if (!Object.hasOwn(VARIABLES, key)) throw new TypeError(`unknown placeholder: ${key}`);
      const value = own(values, key);
      if (value === undefined) throw new TypeError(`missing placeholder: ${key}`);
      return String(value);
    }));
    if (!expanded[0]) throw new TypeError("executable must not be empty");
    [executable, ...args] = expanded; shell = false;
  } else throw new TypeError("command must be a nonempty argv array or trusted shell string");

  return new Promise((resolve) => {
    let child, timer, finished = false, spawnError = null;
    const streams = {
      stdout: { chunks: [], length: 0, truncated: false },
      stderr: { chunks: [], length: 0, truncated: false },
    };
    const collect = (stream, chunk) => {
      const remaining = maxOutputBytes - stream.length;
      if (remaining > 0) {
        const part = Buffer.from(chunk.subarray(0, remaining));
        stream.chunks.push(part); stream.length += part.length;
      }
      if (chunk.length > remaining) stream.truncated = true;
    };
    const kill = () => {
      if (!child?.pid) return;
      if (process.platform !== "win32") {
        try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* already gone or unavailable */ }
      }
      try { child.kill("SIGKILL"); } catch { /* best effort */ }
    };
    const finish = (code, signal, timedOut) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      // Reap descendants still in the process group, even after successful exit.
      kill();
      // A descendant may hold the output pipes open after the command itself
      // exited; close them so "close" and resources cannot hang the caller.
      child?.stdout?.destroy(); child?.stderr?.destroy();
      resolve({
        ok: !timedOut && !spawnError && code === 0,
        stage, code, signal, timedOut,
        stdout: Buffer.concat(streams.stdout.chunks).toString("utf8"),
        stderr: Buffer.concat(streams.stderr.chunks).toString("utf8"),
        stdoutTruncated: streams.stdout.truncated, stderrTruncated: streams.stderr.truncated,
        error: timedOut ? `${stage}: command timed out after ${timeoutMs}ms` : spawnError ? `${stage}: ${spawnError}` : code !== 0 ? `${stage}: command failed (${signal ? `signal ${signal}` : `exit ${code}`})` : null,
      });
    };
    try {
      child = spawn(executable, args, { cwd, env, shell, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      child.stdout.on("data", (chunk) => collect(streams.stdout, chunk));
      child.stderr.on("data", (chunk) => collect(streams.stderr, chunk));
      child.on("error", (error) => { spawnError = error.message.slice(0, 1024); });
      // "exit" does not wait for stdio to close, unlike "close". A descendant
      // holding a pipe must not turn a finished command into a false timeout:
      // give "close" a brief chance to deliver buffered output, then finish.
      child.on("exit", (code, signal) => {
        const grace = setTimeout(() => finish(code, signal, false), 100);
        if (typeof grace.unref === "function") grace.unref();
      });
      child.on("close", (code, signal) => finish(code, signal, false));
      timer = setTimeout(() => finish(null, "SIGKILL", true), timeoutMs);
    } catch (error) {
      spawnError = error.message.slice(0, 1024);
      finish(null, null, false);
    }
  });
}
