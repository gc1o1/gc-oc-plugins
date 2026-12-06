// Model-facing tools: render Markdown or TeX, and report the current PDF.
import { buildDocument } from "./build.js";
import { resolveOptions } from "./options.js";
import { resolveToolchain } from "./toolchain.js";
import { describeCurrent, readCurrent } from "./store.js";
import { pickAssistant, preview } from "./messages.js";

const asResult = (value) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));

async function sessionMessages(ctx, sessionID) {
  if (!sessionID) throw new Error("no active session; pass source explicitly");
  const read = ctx?.session?.context;
  if (typeof read !== "function") throw new Error("session message access is unavailable in this runtime");
  const data = await read.call(ctx.session, { sessionID });
  const all = data?.messages ?? data?.data?.messages ?? (Array.isArray(data) ? data : []);
  return Array.isArray(all) ? all : [];
}

function renderReport(result, options) {
  if (!result.ok) return `LaTeX render failed at ${result.stage}: ${result.error}${result.diagnostics?.length ? `\nDiagnostics:\n${result.diagnostics.join("\n")}` : ""}`;
  const lines = [
    `Rendered ${result.record.title || "document"}: ${result.record.pageCount} page(s).`,
    result.record.pdf ? `PDF: ${result.record.pdf}` : "PDF: disabled (PNG pages only)",
  ];
  if (options.livePdfPath) lines.push(`Live PDF: ${options.livePdfPath}${result.livePdfWarning ? ` (warning: ${result.livePdfWarning})` : ""}`);
  lines.push(`View it with /latex.`);
  if (result.diagnostics.length) lines.push(`Diagnostics:\n${result.diagnostics.slice(0, 20).join("\n")}`);
  return lines.join("\n");
}

export function createLatexTools(ctx = {}) {
  return [
    {
      name: "latex_render",
      description: [
        "Typeset a document with LaTeX and return its PDF and page images.",
        "Pass source to render Markdown (default) or complete TeX; or omit source to render a previous assistant reply from this session (the latest by default, or messageId).",
        "The result is stored for the /latex viewer and mirrored to the configured live PDF when set.",
        "TeX runs external programs and is not sandboxed: only render content you trust.",
      ].join(" "),
      input: {
        type: "object",
        properties: {
          source: { type: "string", description: "Document text. Omit to use an assistant reply from the current session." },
          kind: { type: "string", enum: ["markdown", "tex"], description: "Source language (default markdown)." },
          messageId: { type: "string", description: "Assistant message ID to render instead of the latest one." },
          title: { type: "string", description: "Short label shown in the viewer." },
          sessionID: { type: "string", description: "Session to read messages from; normally supplied by the runtime." },
        },
        additionalProperties: false,
      },
      output: { type: "string" },
      options: { permission: "latex", codemode: true },
      execute: async (input = {}, toolCtx) => {
        try {
          const { options, diagnostics } = resolveOptions(ctx.options ?? {});
          const sessionID = input.sessionID ?? toolCtx?.sessionID ?? toolCtx?.session?.id;
          let source = typeof input.source === "string" ? input.source : "";
          let kind = input.kind === "tex" ? "tex" : "markdown";
          if (!source) {
            if (input.kind === "tex") return "LaTeX render failed: kind tex requires source";
            const messages = await sessionMessages(ctx, sessionID);
            const picked = pickAssistant(messages, { messageId: input.messageId });
            if (!picked) return `LaTeX render failed: no assistant message with text found${input.messageId ? ` for ${input.messageId}` : ""}`;
            source = picked.text;
            kind = "markdown";
          }
          const result = await buildDocument({ source, kind, options: { ...options, title: input.title } });
          if (diagnostics.length) result.diagnostics = [...diagnostics, ...(result.diagnostics ?? [])];
          return renderReport(result, options);
        } catch (error) {
          return `LaTeX render failed: ${error?.message ?? error}`;
        }
      },
    },
    {
      name: "latex_pdf_path",
      description: "Show the current rendered PDF path, page count, title, live-PDF mirror status and external toolchain availability. Renders nothing.",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "string" },
      options: { permission: "latex", codemode: true },
      execute: async () => {
        try {
          const { options } = resolveOptions(ctx.options ?? {});
          const record = readCurrent();
          const lines = [describeCurrent(record)];
          if (record) lines.push(`Pages: ${record.pageCount}`);
          if (options.livePdfPath) lines.push(`Live PDF setting: ${options.livePdfPath}`);
          const toolchain = resolveToolchain(
            { pdfCommand: options.pdfCommand, pngCommand: options.pngCommand },
            { env: process.env, platform: process.platform },
          );
          const stage = (value) => {
            if (value.mode === "auto") return `${value.name} (${value.executable})`;
            if (value.mode === "custom") return "custom command";
            if (value.mode === "disabled") return "disabled";
            return `unavailable — ${value.diagnostic}`;
          };
          lines.push(`TeX engine: ${stage(toolchain.pdf)}`);
          lines.push(`PDF rasterizer: ${stage(toolchain.png)}`);
          if (record?.diagnostics?.length) lines.push(`Diagnostics:\n${record.diagnostics.slice(0, 10).join("\n")}`);
          return lines.join("\n");
        } catch (error) {
          return `LaTeX state unavailable: ${error?.message ?? error}`;
        }
      },
    },
  ];
}

export { preview };
