#!/usr/bin/env node
// canvas/cli.js — the same canvas operations for any agent or shell, no
// plugin runtime required. Payloads are JSON: either inline, @file, or "-" for
// stdin. Output is the human/model text; --json prints the structured result.

import { readFileSync } from "node:fs";
import { drawOp, edit, read, show, publish, publishDirOp, list, remove, canvasHome, scenePath } from "./ops.js";

const USAGE = `canvas — draw and read text-friendly diagrams

usage:
  canvas draw  '<json>'     add shapes (see payload below)
  canvas edit  '<json>'     {action, canvas, ids, dx, dy, width, height, background}
  canvas read  '<json>'     readback options: canvas, mode, cell, region, point, format
  canvas show  '<json>'     rasterise a canvas to PNG and publish it
  canvas publish '<json>'   copy an existing image into the publish directory
  canvas publish-dir '<json>'  report/set/forget the publish directory
  canvas list               list saved canvases
  canvas remove '<json>'    delete a canvas
  canvas path               print the state directory

common flags:
  --canvas NAME    shorthand for "canvas":"NAME" in the payload
  --json           print the structured result instead of text
  --no-preview     set preview:false (draw/show)
  -                read the JSON payload from stdin
  @FILE            read the JSON payload from FILE

payload for draw:
  {"canvas":"main","width":960,"height":540,"clear":true,
   "shapes":[
     {"kind":"rect","x":40,"y":40,"w":200,"h":100,"color":"blue","angle":-8},
     {"kind":"circle","cx":400,"cy":120,"r":60,"color":"red","fill":"yellow"},
     {"kind":"arrow","x1":240,"y1":90,"x2":340,"y2":90},
     {"kind":"curve","points":[[40,340],[120,260],[200,340],[280,260]],"closed":true,"fill":"#cfe8ff","color":"blue"},
     {"kind":"text","x":40,"y":160,"text":"hello","scale":2}
   ]}

shape kinds: line arrow rect circle ellipse pixel text polyline curve image
rotation:    angle (degrees, clockwise) and optional origin [x,y] apply to
             line, arrow, rect, ellipse, polyline and curve
colours:    #rrggbb / #rgb or palette names (red, blue, green, orange, ...)
fills:      a colour string, or a gradient object:
             {"type":"linear","from":[x0,y0],"to":[x1,y1],"stops":[[0,"#112233"],[1,"#ffffff"]]}
             {"type":"radial","center":[cx,cy],"radius":120,"stops":[[0,"#fff"],[1,"#000"]]}
soft edges: "feather":10 ramps fill and stroke alpha over a 10px band
blends:     "blend":"multiply" | "screen" | "overlay" (default normal)

examples:
  canvas draw '{"shapes":[{"kind":"text","x":20,"y":20,"text":"hi"}]}'
  canvas read '{"canvas":"main","mode":"ids"}' --json
  canvas show '{"canvas":"main"}' --canvas main
  canvas publish-dir '{"dir":"~/Pictures/canvas"}'
  canvas publish '{"file":"plot.png","name":"pnl"}'
  canvas publish-dir '{"clear":true}'
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") flags.json = true;
    else if (arg === "--no-preview") flags.preview = false;
    else if (arg === "--canvas" || arg === "--name") {
      flags.canvas = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--canvas=")) flags.canvas = arg.slice(9);
    else if (arg.startsWith("--name=")) flags.canvas = arg.slice(7);
    else if (arg === "-h" || arg === "--help") flags.help = true;
    else positional.push(arg);
  }
  return { positional, flags };
}

function loadPayload(token) {
  if (!token || token === "-") {
    if (!token) return {};
    return JSON.parse(readFileSync(0, "utf8"));
  }
  const text = token.startsWith("@") ? readFileSync(token.slice(1), "utf8") : token;
  return JSON.parse(text);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [command, payloadToken] = positional;
  if (!command || flags.help || command === "help") {
    process.stdout.write(USAGE);
    return 0;
  }

  if (command === "path") {
    process.stdout.write(`${canvasHome()}\n`);
    return 0;
  }

  if (command === "list") {
    const result = await list();
    process.stdout.write(`${flags.json ? JSON.stringify(result.data, null, 2) : result.text}\n`);
    return 0;
  }

  const payload = { ...loadPayload(payloadToken) };
  if (flags.canvas) payload.canvas = flags.canvas;
  if (flags.preview === false) payload.preview = false;

  const table = { draw: drawOp, edit, read, show, publish, "publish-dir": publishDirOp, remove };
  const op = table[command];
  if (!op) {
    process.stderr.write(`canvas: unknown command "${command}"\n\n${USAGE}`);
    return 2;
  }

  const result = await op(payload);
  if (flags.json) process.stdout.write(`${JSON.stringify({ text: result.text, ...result.data }, null, 2)}\n`);
  else process.stdout.write(`${result.text}\n`);
  return 0;
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((error) => {
    const message = String(error?.message ?? error);
    process.stderr.write(`canvas: ${message}\n`);
    if (process.env.CANVAS_DEBUG) process.stderr.write(`${error?.stack ?? ""}\n`);
    process.exit(1);
  });
