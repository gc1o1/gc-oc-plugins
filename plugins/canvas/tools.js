// canvas/tools.js — the model-facing canvas tools. The definitions are plain
// objects (the server runtime resolves no @opencode/plugin* import); index.js
// hands them to ctx.tool.transform. Every tool reads/writes the same store as
// the CLI, so an agent and a shell user see one set of canvases.

import { drawOp, edit, read, show, publish, publishDirOp, list, remove } from "./ops.js";

const SHAPE_PROPERTIES = {
  kind: {
    type: "string",
    enum: ["line", "arrow", "rect", "circle", "ellipse", "pixel", "text", "polyline", "curve", "image"],
    description:
      "Shape kind. `square`/`box` are accepted aliases of rect, `oval` of ellipse, `point` of pixel, `spline` of curve, `img`/`photo` of image.",
  },
  id: {
    type: "string",
    description: "Optional stable id (e.g. r1, t4). Reusing an existing id replaces that object when replace:true; omit to auto-assign.",
  },
  x: { type: "number", description: "x anchor: left edge (rect/text/pixel), centre (circle/ellipse), or start point for lines/polylines." },
  y: { type: "number", description: "y anchor, same convention as x. y grows downward." },
  x1: { type: "number", description: "line/arrow start x." },
  y1: { type: "number", description: "line/arrow start y." },
  x2: { type: "number", description: "line/arrow end x." },
  y2: { type: "number", description: "line/arrow end y." },
  w: { type: "number", description: "rect/image width (px). Image defaults to its intrinsic size, scaled down to fit the canvas." },
  h: { type: "number", description: "rect/image height (px). Image defaults to its intrinsic size, scaled down to fit the canvas." },
  src: { type: "string", description: "image: path to a PNG, JPEG, GIF, BMP or WebP file. Absolute, ~/ and cwd-relative paths work. PNG decodes natively; other formats need python3 with Pillow." },
  cx: { type: "number", description: "circle/ellipse centre x." },
  cy: { type: "number", description: "circle/ellipse centre y." },
  r: { type: "number", description: "circle radius (px)." },
  rx: { type: "number", description: "ellipse x radius." },
  ry: { type: "number", description: "ellipse y radius." },
  radius: { type: "number", description: "rect corner radius (px)." },
  size: { type: "number", description: "pixel: side length in px (default 1)." },
  text: { type: "string", description: "text content; `\\n` starts a new line (monospace bitmap font)." },
  scale: { type: "integer", description: "text magnification 1-8 (default 1; 1 = 10x20 px per character)." },
  align: { type: "string", enum: ["left", "center", "right"], description: "text anchor relative to x (default left)." },
  points: {
    type: "array",
    description: "polyline/curve vertices, each [x,y] or {x,y}. A curve passes smoothly through them.",
    items: {},
  },
  closed: { type: "boolean", description: "polyline/curve: join the last point back to the first." },
  tension: { type: "number", description: "curve: spline tension 0..1 (default 0.5; 0 makes straight segments)." },
  angle: {
    type: "number",
    description: "Rotation in degrees, clockwise (default 0). Applies to line, arrow, rect, ellipse, polyline and curve; text, pixel and image ignore it.",
  },
  origin: {
    type: "array",
    description: "Rotation centre [x,y]. Defaults to the centre of the shape's unrotated bounding box.",
    items: { type: "number" },
    minItems: 2,
    maxItems: 2,
  },
  head: { type: "number", description: "arrow head length in px (default max(8, 4*width))." },
  color: { type: "string", description: "Stroke colour: #rrggbb, #rgb, or a palette name (red, blue, green, orange, purple, gray, black, ...)." },
  fill: {
    description:
      "Fill for rect/circle/ellipse/closed polyline/closed curve: a colour string, or a linear/radial gradient object. Omit for an outline only.",
    oneOf: [
      { type: "string", description: "Colour: #rrggbb, #rgb, or a palette name." },
      {
        type: "object",
        description: "Gradient fill evaluated in the shape's unrotated local space.",
        properties: {
          type: { type: "string", enum: ["linear", "radial"] },
          from: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "linear: start point [x,y]." },
          to: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "linear: end point [x,y]." },
          center: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "radial: centre [x,y]." },
          radius: { type: "number", description: "radial: circle radius (alias `r`)." },
          r: { type: "number", description: "radial: alias of `radius`." },
          rx: { type: "number", description: "radial: ellipse x radius." },
          ry: { type: "number", description: "radial: ellipse y radius." },
          stops: {
            type: "array",
            minItems: 2,
            description: "At least two [offset 0..1, colour] stops, sorted automatically.",
            items: {
              type: "array",
              minItems: 2,
              maxItems: 2,
              items: [{ type: "number" }, { type: "string" }],
            },
          },
        },
        required: ["type", "stops"],
        additionalProperties: false,
      },
    ],
  },
  width: { type: "number", description: "Stroke width in px (default 1)." },
  feather: {
    type: "number",
    description: "Soft edge width in px (>=0, default 0). Ramps fill and stroke alpha over the edge; ignored by text, pixel and image.",
  },
  blend: {
    type: "string",
    enum: ["normal", "multiply", "screen", "overlay"],
    description: "Blend mode against what is already painted (default normal).",
  },
  dash: {
    type: "array",
    description: "Dash pattern in px, e.g. [6,4]. Omit for a solid stroke.",
    items: { type: "number" },
  },
  opacity: { type: "number", description: "0-1, default 1." },
};

const SHAPE_SCHEMA = {
  type: "object",
  properties: SHAPE_PROPERTIES,
  additionalProperties: false,
};

const CANVAS_FIELD = {
  type: "string",
  description: 'Canvas name; letters, digits, dot, dash, underscore. Default "main". Separate drawings can live on separate canvases.',
};

const PREVIEW_FIELD = {
  type: "boolean",
  description: "Include a compact ASCII preview of the result (default true). Set false for large canvases or batch edits.",
};

function asResult(result) {
  return { output: result.text, content: result.text };
}

export function createCanvasTools() {
  return [
    {
      name: "canvas_draw",
      description: [
        "Draw on a persistent 2-D canvas: lines, arrows, rectangles, circles, ellipses, single pixels, polylines, smooth curves and text labels.",
        "Fills may be flat colours or linear/radial gradients; `feather` softens edges and `blend` mixes glazes (multiply, screen, overlay).",
        "This is how you express diagrams, plots, sketches and spatial layouts without generating an image. Coordinates are pixels with (0,0) top-left; the default canvas is 960x540.",
        "Every call returns an ASCII rendering of the canvas, so you can check what you drew WITHOUT a vision model. Colours are reported in the legend; geometry is exact.",
        "Use canvas_read for a labelled grid / hit testing, and canvas_show to publish a PNG for the user.",
        "Draw several shapes per call: one call with a whole diagram is cheaper than many small calls. Use text labels with ids so later edits are easy.",
      ].join(" "),
      input: {
        type: "object",
        properties: {
          canvas: CANVAS_FIELD,
          width: { type: "number", description: "Canvas width in px (default 960). Changing it resizes the canvas." },
          height: { type: "number", description: "Canvas height in px (default 540)." },
          background: { type: "string", description: "Background colour (default #ffffff)." },
          clear: { type: "boolean", description: "Start from a blank canvas, keeping the name." },
          replace: { type: "boolean", description: "Overwrite objects whose id already exists instead of erroring." },
          preview: PREVIEW_FIELD,
          shapes: { type: "array", description: "Shapes to add, painted in array order (later shapes cover earlier ones).", items: SHAPE_SCHEMA },
        },
        required: ["shapes"],
        additionalProperties: false,
      },
      output: { type: "string" },
      options: { permission: "canvas", codemode: true },
      execute: async (input) => asResult(await drawOp(input)),
    },
    {
      name: "canvas_edit",
      description: [
        "Change an existing canvas without redrawing it: delete objects by id, translate them by (dx,dy), clear, resize, change the background, or undo/redo the last change.",
        "Use action \"list\" to see the canvas summary. Objects keep their ids, so edit-then-read is a cheap refinement loop.",
      ].join(" "),
      input: {
        type: "object",
        properties: {
          canvas: CANVAS_FIELD,
          action: {
            type: "string",
            enum: ["delete", "move", "clear", "resize", "background", "undo", "redo", "list"],
            description: "What to change.",
          },
          ids: {
            type: "array",
            description: "Object ids for delete/move (e.g. [\"r2\",\"t5\"]).",
            items: { type: "string" },
          },
          dx: { type: "number", description: "move: horizontal delta in px." },
          dy: { type: "number", description: "move: vertical delta in px." },
          width: { type: "number", description: "resize: new width in px." },
          height: { type: "number", description: "resize: new height in px." },
          background: { type: "string", description: "resize/background: new background colour." },
        },
        required: ["action"],
        additionalProperties: false,
      },
      output: { type: "string" },
      options: { permission: "canvas", codemode: true },
      execute: async (input) => asResult(await edit(input)),
    },
    {
      name: "canvas_read",
      description: [
        "Read a canvas back as text: an ASCII grid with coordinate rulers, a legend of every object (id, kind, geometry, colour) and layout warnings.",
        "Non-visual by design — no image or vision model is involved. Use mode \"ids\" to see which object owns each cell, or format \"json\" for exact coordinates.",
        "Hit testing: pass point {x,y} to list the objects under that pixel; pass region {x,y,w,h} to read or list only part of a large canvas.",
      ].join(" "),
      input: {
        type: "object",
        properties: {
          canvas: CANVAS_FIELD,
          format: { type: "string", enum: ["ascii", "json"], description: "ascii (default) or json (full object geometry)." },
          mode: { type: "string", enum: ["shade", "ids", "plain"], description: "shade: coverage characters (default); ids: legend letter per cell; plain: # for painted cells." },
          cell: { type: "number", description: "Pixels per ASCII cell (default 10; auto-grown to fit maxCols/maxRows)." },
          maxCols: { type: "number", description: "Maximum grid width (default 100)." },
          maxRows: { type: "number", description: "Maximum grid height (default 60)." },
          ruler: { type: "boolean", description: "Print coordinate rulers (default true)." },
          legend: { type: "boolean", description: "Print the object legend (default true)." },
          warnings: { type: "boolean", description: "Print layout warnings (default true)." },
          region: {
            type: "object",
            description: "Read only this pixel rectangle.",
            properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } },
            required: ["x", "y", "w", "h"],
            additionalProperties: false,
          },
          point: {
            type: "object",
            description: "Hit test a single pixel: lists the objects painted there, topmost first.",
            properties: { x: { type: "number" }, y: { type: "number" } },
            required: ["x", "y"],
            additionalProperties: false,
          },
          tolerance: { type: "number", description: "Hit-test slack in px (default 0)." },
        },
        additionalProperties: false,
      },
      output: { type: "string" },
      options: { permission: "canvas", codemode: true },
      execute: async (input) => asResult(await read(input)),
    },
    {
      name: "canvas_show",
      description: [
        "Rasterise a canvas to a PNG and copy it into the user's publish directory so they can open it (for example in an image viewer).",
        "Use this only when the user wants to LOOK at the drawing; canvas_draw/canvas_read already return a text rendering you can reason about.",
        "The first time, if no directory is set, the result asks you to get one from the user and remember it with canvas_publish_dir.",
        "Returns the local export path, the published path when configured, and an ASCII preview.",
      ].join(" "),
      input: {
        type: "object",
        properties: {
          canvas: CANVAS_FIELD,
          filename: { type: "string", description: "Logical name for the installed image (timestamp and extension are added)." },
          supersample: { type: "number", description: "Anti-aliasing factor 1-4 (default 3)." },
          preview: PREVIEW_FIELD,
        },
        additionalProperties: false,
      },
      output: { type: "string" },
      options: { permission: "canvas", codemode: true },
      execute: async (input) => asResult(await show(input)),
    },
    {
      name: "canvas_publish",
      description: [
        "Copy an existing image file (PNG, JPEG, GIF, BMP or WebP) into the user's publish directory under a timestamped name, so the user can open it.",
        "Use this for images produced outside the canvas, such as matplotlib or PIL output. Use canvas_show instead when the picture is a canvas.",
        "Nothing is overwritten: an existing name gets a _1, _2, ... suffix.",
      ].join(" "),
      input: {
        type: "object",
        properties: {
          file: { type: "string", description: "Path to the image file. ~ is expanded; relative paths resolve from the working directory." },
          name: { type: "string", description: "Logical name for the published file (default: the source file name; timestamp and extension are added)." },
        },
        required: ["file"],
        additionalProperties: false,
      },
      output: { type: "string" },
      options: { permission: "canvas", codemode: true },
      execute: async (input) => asResult(await publish(input)),
    },
    {
      name: "canvas_publish_dir",
      description: [
        "Report, set or forget the directory where canvas_show and canvas_publish put images for the user.",
        "Call it with no arguments to see the current directory. With dir, validate and remember that directory (creating it if needed). With clear, forget it.",
        "Ask the user which folder they can open before setting it for the first time. The choice is stored under the canvas state directory and reused in later sessions.",
      ].join(" "),
      input: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Directory to publish into. ~ is expanded; relative paths resolve from the working directory." },
          clear: { type: "boolean", description: "Forget the remembered directory instead of setting one." },
        },
        additionalProperties: false,
      },
      output: { type: "string" },
      options: { permission: "canvas", codemode: true },
      execute: async (input) => asResult(await publishDirOp(input)),
    },
    {
      name: "canvas_list",
      description: "List saved canvases (name, size, object count, last update) or delete one with delete:true.",
      input: {
        type: "object",
        properties: {
          canvas: CANVAS_FIELD,
          delete: { type: "boolean", description: "Delete the named canvas instead of listing." },
        },
        additionalProperties: false,
      },
      output: { type: "string" },
      options: { permission: "canvas", codemode: true },
      execute: async (input) => asResult(input.delete ? await remove(input) : await list()),
    },
  ];
}

export const CANVAS_TOOL_NAMES = [
  "canvas_draw",
  "canvas_edit",
  "canvas_read",
  "canvas_show",
  "canvas_publish",
  "canvas_publish_dir",
  "canvas_list",
];
