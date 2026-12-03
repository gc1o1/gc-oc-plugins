# canvas

Drawing tools for agents. A model can add lines, arrows, rectangles, circles,
ellipses, pixels, polylines, smooth curves, text and existing images to a
persistent 2-D canvas, rotate the geometric shapes, fill them with gradients,
soften their edges and blend them together, then read the result back **as
text** — no image generation and no vision model required.

The same operations are available three ways: as OpenCode tools
(`canvas_draw`, `canvas_edit`, `canvas_read`, `canvas_show`, `canvas_publish`,
`canvas_publish_dir`, `canvas_list`), as a standalone JSON CLI (`canvas`), and
as plain JavaScript modules that another agent harness can import. In the
OpenCode TUI, a `/canvas` command opens a viewer panel, so the drawing can be
inspected without exporting a PNG.

## Why

Most agents can reason about space but cannot produce a picture. Canvas gives
them a small, exact drawing surface plus a textual readback that describes the
geometry cell by cell: an ASCII grid with coordinate rulers, a legend of up to
60 objects (id, kind, coordinates, colour) plus a count of any remainder, hit
testing, and layout warnings. The
model always knows what is on the canvas, so it can correct a diagram without
ever "seeing" it.

## Tools

| Tool | Purpose |
| --- | --- |
| `canvas_draw` | Add one or many shapes; returns ids and an ASCII preview. |
| `canvas_edit` | Delete/move by id, clear, resize, change background, undo/redo, summarise. |
| `canvas_read` | Full labelled ASCII grid, ids mode, JSON geometry, point/region inspection. |
| `canvas_show` | Rasterise to PNG, export it locally, and publish it to the remembered directory. |
| `canvas_publish` | Copy an existing image (PNG/JPEG/GIF/BMP/WebP) into the publish directory. |
| `canvas_publish_dir` | Show, set, or clear the remembered publish directory. |
| `canvas_list` | List saved canvases or delete one. |

Coordinates are pixels, `(0,0)` is the top-left, and `y` grows downward. The
default canvas is 960x540; dimensions are capped at 4000x4000 px and a canvas
holds at most 2000 objects. Later shapes paint over earlier ones.

### Common options

`canvas_draw`, `canvas_edit`, `canvas_read` and `canvas_show` accept `canvas`
(default `main`). `canvas_draw` also accepts `width` and `height` (default
960x540, max 4000 each), `background` (default `#ffffff`), `clear` to start
from a blank canvas while keeping the name, `replace` to overwrite objects
whose ids already exist, and `preview` to control the compact ASCII preview
(default true). `canvas_show` accepts `filename`, `supersample` (1-4, default
3) and `preview`; `canvas_publish` accepts `name`. `canvas_read` accepts
`tolerance` (hit-test slack in px, default 0) together with `point`.

### Shapes

| Kind | Geometry | Fill |
| --- | --- | --- |
| `line` | `x1,y1` → `x2,y2` | — |
| `arrow` | `x1,y1` → `x2,y2`, optional `head` length | — |
| `rect` | `x,y,w,h`, optional corner `radius` | `fill` (colour or gradient) |
| `circle` | `cx,cy,r` | `fill` (colour or gradient) |
| `ellipse` | `cx,cy,rx,ry` | `fill` (colour or gradient) |
| `pixel` | `x,y`, optional `size` (default 1) | — |
| `text` | `x,y,text`, optional `scale` 1-8 and `align` left/center/right | — |
| `polyline` | `points: [[x,y], ...]`, optional `closed` | `fill` when closed (colour or gradient) |
| `curve` | `points: [[x,y], ...]`, optional `closed` and `tension` 0..1; smooth spline through the points | `fill` when closed (colour or gradient) |
| `image` | `src`, `x,y,w,h`; omitted `w`/`h` keep the file's aspect ratio | — |

Kind aliases are accepted: `rectangle`/`box`/`square` for `rect`,
`round`/`dot` for `circle`, `oval` for `ellipse`, `point`/`px` for `pixel`,
`label`/`string`/`word` for `text`, `path`/`polygon`/`triangle` for `polyline`,
`spline` for `curve`, and `img`/`picture`/`photo` for `image`.

Common properties: `color`, `width` (stroke px), `dash` (e.g. `[6,4]`),
`opacity`, `feather` (soft-edge px, default 0), `blend`
(`normal`/`multiply`/`screen`/`overlay`), and an optional stable `id`.
Reusing an existing id with `replace: true` replaces that object; otherwise
ids are assigned automatically (`r1`, `c2`, `t3`, `u4`, ...). Colour accepts
`#rrggbb`, `#rgb`, or a palette name such as `red`, `blue`, `green`, `orange`,
`purple`, `gray`, `black`, `white`.

Text uses a built-in monospace bitmap font: 10x20 px per character at scale 1,
printable ASCII only. `\n` starts a new line.

Image objects place a PNG, JPEG, GIF, BMP or WebP file on the canvas. `src` may
be absolute, start with `~/`, or be relative to the process working directory.
When both `w` and `h` are omitted the image keeps its aspect ratio and is
scaled down to fit the canvas; when only one is given the other follows the
aspect ratio. Images support `opacity` and are painted in object order, so
later shapes can draw over them. PNG decodes natively; other formats use
`python3` with Pillow. A missing or undecodable file draws a magenta
placeholder and adds a warning instead of failing an existing canvas.

```json
{"kind":"image","src":"~/Pictures/background.png","x":0,"y":0,"w":480,"h":270}
```

### Curves

A `curve` passes a smooth Catmull-Rom spline through its `points`, so a few
control points make an organic outline. `tension` runs 0..1: `0` joins the
control points with straight segments, `0.5` (the default) is the classic
Catmull-Rom spline, and higher values overshoot more. Open curves use the first
and last points as end tangents; `closed: true` wraps the spline and can also
be filled. The stroke follows the sampled spline and `dash` still applies.

```json
{"kind":"curve","points":[[40,120],[90,60],[140,120],[190,70]],"closed":true,"fill":"#cfe8ff","color":"blue","width":2,"tension":0.5}
```

```json
{"kind":"curve","points":[[20,200],[80,120],[160,220]],"color":"brown","width":3}
```

`canvas_read` reports the number of control points and whether the curve is
open or closed; its position and bounds come from the sampled spline.

### Rotation

`angle` rotates a shape clockwise in degrees (default `0`; any finite value is
normalised into the range -180..180). It applies to `line`, `arrow`, `rect`,
`ellipse`, `polyline` and `curve`. `origin: [x,y]` sets the pivot; without it
the shape turns about the centre of its unrotated bounding box. `text`,
`pixel` and `image` ignore `angle`, so payloads that carry one keep their old
rendering.

```json
{"kind":"ellipse","cx":200,"cy":160,"rx":90,"ry":40,"angle":-15,"fill":"#ffe0b2","color":"orange","width":2}
{"kind":"rect","x":300,"y":100,"w":80,"h":40,"angle":30,"origin":[340,140],"color":"blue"}
```

The text readback and the rasteriser agree: `canvas_read` reports the
axis-aligned bounding box of the rotated shape, and the raster covers the
pixels of the rotated geometry.

### Gradient fills

`fill` accepts a colour string as before, or a gradient object. A linear
gradient runs from `from` to `to`; a radial gradient is centred on `center`
and uses `radius` (or `rx`/`ry` for an elliptical falloff). `stops` is a list
of `[offset, colour]` pairs with offsets 0..1: at least two are required, they
are sorted on load, colours are validated immediately, and sampling is linear
in sRGB with the end colours held outside the stop range.

Gradient coordinates are in the shape's unrotated local space, so a rotated
shape carries its gradient with it. Strokes stay plain colours, and `opacity`
applies on top of the gradient.

```json
{"kind":"ellipse","cx":240,"cy":180,"rx":160,"ry":90,"fill":{"type":"radial","center":[240,180],"radius":160,"stops":[[0,"#fff7e0"],[0.55,"#f2c200"],[1,"#8c564b"]]},"color":"#8c564b","width":2}
{"kind":"rect","x":40,"y":40,"w":400,"h":120,"fill":{"type":"linear","from":[40,40],"to":[440,160],"stops":[[0,"#08306b"],[1,"#17becf"]]},"width":0}
```

`canvas_read` shows the gradient type in the legend and a representative
(average-stop) colour, so the text readback stays meaningful without vision.

### Soft edges (feather)

`feather` is a soft-edge width in px (>= 0, default 0). Coverage follows
`alpha = clamp(0.5 - d/feather, 0, 1)` from the signed distance `d`: fully
opaque `feather/2` inside the edge, 50% exactly on the edge, transparent
`feather/2` outside. It applies to both the fill and the stroke, so thin
feathered strokes fade out instead of ending in a hard line. It is ignored by
`text`, `pixel` and `image`.

```json
{"kind":"ellipse","cx":180,"cy":120,"rx":70,"ry":45,"fill":"#e8c8a8","color":"#a07050","width":2,"feather":12}
```

Feathering widens the painted region, so the renderer expands its working
bounds by half the ramp; shapes may still be clipped by the canvas itself.

### Blend modes

`blend` selects how a shape composites over what is already on the canvas:
`normal` (default), `multiply`, `screen` or `overlay`. The formula runs per
channel between the source colour and the current destination, then the result
is composited with the shape's alpha, so `opacity` and `feather` still apply.
Later shapes still paint on top; blend modes are for glazes, shadows and
colour grading.

```json
{"kind":"rect","x":20,"y":20,"w":220,"h":140,"fill":"#b0c4de","blend":"multiply","feather":8}
{"kind":"ellipse","cx":200,"cy":150,"rx":80,"ry":50,"fill":"#ffd700","blend":"overlay","opacity":0.7}
```

Colours are blended in sRGB: `multiply` darkens, `screen` lightens, and
`overlay` increases contrast.

### Reading back

- `mode: "shade"` (default) ranks cell coverage with `" .:-=+*#%@"`.
- `mode: "ids"` prints the legend letter of the topmost object in each cell.
- `mode: "plain"` prints `#` for any painted cell.
- `ruler`, `legend`, and `warnings` default to true.
- `point: {x,y}` lists the objects painted at one pixel, topmost first;
  `tolerance` adds hit-test slack in pixels (default 0).
- `region: {x,y,w,h}` crops the grid and legend to part of a large canvas.
- `format: "json"` returns the exact scene: size, background, content `bounds`,
  and every object's geometry.
- `cell`, `maxCols` and `maxRows` control the grid resolution; the cell size
  grows automatically so a large canvas still fits.

Warnings flag an empty canvas, shapes off the canvas, zero-size shapes, empty
text, text labels that overlap other labels, objects hidden behind a later
filled shape, very large object counts, and image files that cannot be decoded.

## TUI viewer

Where OpenCode runs with a TUI, the plugin also ships a `./tui` half:

- `/canvas` (palette: **Canvas viewer**) opens the current canvas in a session
  panel. Opening outside a session is refused with a toast.
- The panel draws the scene with the terminal's image protocol when available
  (kitty graphics or sixel) and with coloured blocks otherwise. Press `v` to
  toggle the image and block views. The block view averages one scene cell into
  one character and paints it as a coloured `█` run. The view uses the full
  terminal width and height (minus the bottom status row), so both image and
  block views draw the picture as large as possible while preserving its aspect
  ratio for terminal cells, which are about twice as tall as wide. It
  letterboxes the result instead of stretching it to the panel, and keeps the
  footer with the key hints visible below the picture in both views.
- `m` or the header's **[ draw ]** button toggles the drawing toolbar and mouse
  drawing. Left-drag in the picture with the pen tool to sketch freehand; the
  stroke is previewed live and saved as a polyline when the button is released.
  A single click draws a dot. Previews are refreshed at most every 90 ms:
  freehand strokes paint only the new segments, while shape previews are
  recomputed from the current drag. The saved shape is always recomputed from
  the final pointer position.
- The toolbar has two rows. The first row selects a tool with a click, or with
  `1`-`7`: **pen** (freehand), **line**, **arrow**, **rect**, **circle**,
  **ellipse** and **text**. Drag with a shape tool to preview it and save one
  semantic scene object (`rect`, `circle`, ...) instead of a polyline, so
  `canvas_read` names the shape. The circle tool places its centre at the
  press point and sets the radius from the current drag distance; the ellipse
  tool still fits an oval inside the drag box. A drag that is too small is
  discarded with a status message rather than saved as a stray dot.
- The second row is the palette: black (default), red, orange, green, blue,
  purple, gray and white, plus `w <n>` for stroke width and `s <n>` for text
  scale. `c` cycles colours, `w` cycles widths 1/2/3/5/8, and `s` cycles text
  scales 1/2/3/4/6/8. Clicking a swatch, `w` or `s` does the same.
- With the text tool, click where the label should start. A prompt asks for the
  text, then saves it at that point with the current colour and scale. Text is a
  first-class scene object, so it stays searchable and readable without vision.
- `u` undoes the last change. Drawing works in both the image and block views,
  and leaves the normal tool/ASCII readback path unchanged.
- `=` or `+` zooms in and `-` zooms out; the mouse wheel over the canvas does
  the same. The levels run 1x, 1.5x, 2x, 3x, 4x, 6x, 8x, 12x, 16x, 24x and 32x,
  and the header shows the current level. While zoomed, the arrow keys pan and
  the crop is scaled to fill the panel. Switching canvas resets the view.
- `n`/`p` or `PageUp`/`PageDown` cycle canvases and `r` refreshes. Shortcuts
  apply while the canvas has focus. The canvas opens full-screen and has no
  half-screen mode. While it is open, `esc` closes the panel. The canvas
  consumes `esc` while it is open, so during that time `esc` cannot interrupt a
  running response. The header's **[ x ]** button also closes the panel.
- The panel opens on the **canvas list**, not on a canvas: nothing is loaded or
  rendered until you open a row, so `/canvas` starts quickly regardless of how
  heavy the last drawing is. With nothing loaded, `esc`, `q`, `l` or **[ back ]**
  closes the panel rather than painting a canvas; opening a row is the first
  render.
- `l` or the header's **[ list ]** button replaces the picture with the saved
  canvas list, newest first, showing name, size, object count and bytes, plus
  update time when the terminal is at least 110 columns wide. `up`/`down` or
  `j`/`k` select a row, `PageUp`/`PageDown` page, `Home`/`End` jump, and `Enter`
  opens the selected canvas. The mouse wheel scrolls the list; drawing and zoom
  are inactive while it is open. Row details are cached per canvas and rebuilt
  only when a scene file's size or mtime changes, so opening the list does not
  re-read and re-validate every drawing. The **[ new ]** button (or `n`) creates
  a canvas straight from the list.
- In the list, `d`, `space` or the header's **[ mark ]** button ticks the
  selected row for deletion without touching the filesystem (the button reads
  **[ unmark ]** on a marked row). The status cell before the name shows `x`
  for a marked row, `*` for the open canvas, and blank when it is neither; a
  marked open canvas shows `x`. When the heading row has room it appends the
  legend `x = marked`; the list header shows the canvas count and, when space
  allows, the number of marks. Marked rows use the danger colour (the selected
  row keeps the accent colour). Pressing `x` or the
  **[ delete N ]** button then asks once, listing up to six marked names and
  `+N more`, and deletes every marked canvas. Cancelling keeps the marks. A
  successful expunge clears them, refreshes the list, keeps it open and clamps
  the selection to a surviving row; if the open canvas was among the deleted
  ones its view is reset and nothing is loaded until a row is opened again.
  Marks are pruned when a canvas disappears and cleared when the list or panel
  closes. `x` with nothing marked shows a warning instead of a dialog.
- Clicking a row selects it; the header's **[ open ]** button opens it. `esc`,
  `q` or `l` (or **[ back ]**) returns to the current canvas without closing
  the panel.
- `Shift+N` or the header's **[ new ]** button asks for a name and creates a blank
  960x540 canvas, then switches the viewer to it so drawing can start right
  away. An existing canvas is never overwritten; choose another name instead.
- `d` or the header's **[ delete ]** button deletes the current canvas while the
  list is closed. A confirmation dialog is shown first; deleting is permanent.
  The viewer then switches to the newest remaining canvas, or shows an empty
  state if none are left.
- `x` exports the full canvas as a PNG while the list is closed (inside the
  list, `x` expunges marked rows). Each export opens a directory prompt,
  prefilled with the last choice (absolute, `~/...`, or relative to the TUI's
  working directory); the choice is remembered across restarts and is the same
  directory `canvas_show` and `canvas_publish` publish to when
  `CANVAS_PUBLISH_DIR` is unset. The plugin ships with no export directory of
  its own.
- The panel polls the scene file, so a drawing made by the agent appears while
  the panel is open — no `canvas_show` and no external image viewer required.
  Image objects are composited into both the image and block views; draw over
  them with the normal tools. If an image file changes, `r` or a scene change
  refreshes the view.
- Adding a shape appends one object, so the viewer copies its cached raster and
  paints only that object instead of re-rendering the whole scene. Drawing on a
  canvas with a large image therefore stays responsive. Edits, undo/redo,
  deletes, resizes, background changes and `r` re-render the full scene.
- Plugin options: `canvas` sets the initial canvas name, and `enabled: false`
  disables the TUI half.

## CLI

The CLI needs only Node (18+). It stores canvases in a per-user state
directory; override it with `CANVAS_HOME`. No npm dependencies.

```sh
canvas draw '{"canvas":"flow","shapes":[
  {"kind":"rect","id":"box1","x":40,"y":40,"w":160,"h":80,"color":"blue"},
  {"kind":"arrow","x1":200,"y1":80,"x2":300,"y2":80},
  {"kind":"text","x":40,"y":140,"text":"input","scale":2}
]}'

canvas read '{"canvas":"flow","mode":"ids"}'
canvas read '{"canvas":"flow","point":{"x":100,"y":60}}'
canvas edit '{"canvas":"flow","action":"move","ids":["box1"],"dx":10,"dy":0}'
canvas draw '{"canvas":"flow","shapes":[{"kind":"image","src":"~/Pictures/logo.png","x":20,"y":20,"w":120}]}'
canvas draw '{"canvas":"art","shapes":[{"kind":"ellipse","cx":120,"cy":80,"rx":70,"ry":40,"fill":{"type":"radial","center":[120,80],"radius":70,"stops":[[0,"#ffffff"],[1,"#08306b"]]},"feather":10,"blend":"multiply"}]}'
canvas show '{"canvas":"flow","filename":"flow"}'
canvas publish-dir '{"dir":"~/Pictures/screenshots"}'
canvas publish '{"file":"~/plots/chart.png","name":"chart"}'
canvas list
canvas remove '{"canvas":"flow"}'
canvas path
```

Payloads can be inline JSON, `@file.json`, or `-` for stdin. `--canvas NAME`
(or `--name NAME`) sets the canvas, `--json` prints the structured result, and
`--no-preview` suppresses the preview on `draw`/`show`. Gradient fills,
`feather` and `blend` use the same shape fields as the tools and are described
under [Shapes](#shapes).

## Storage, export and publishing

Each canvas is one JSON file in the state directory. Writes take a lock and use
a temporary file plus rename, so two agents cannot corrupt a canvas. The last
25 changes are kept for `undo`/`redo`. Settings live next to the canvases in
`config/settings.json`, so they are per-user and shared by the tools, the CLI
and the TUI half.

`canvas_show` always writes a timestamped PNG into `<state>/exports`. If a
publish directory has been remembered, it also copies the image there under a
unique, timestamped name (`<stamp>-<name>.png`, then `_1`, `_2`, ...), so
concurrent sessions never overwrite each other. With no directory set, the
local export is still reported and the tool asks the agent to choose one with
`canvas_publish_dir`: nothing is guessed and no machine-specific path is
compiled in.

`canvas_publish` does the same for an image the canvas did not produce (for
example a chart saved by another script). `canvas_publish` accepts PNG, JPEG,
GIF, BMP and WebP; `canvas_show` always renders and writes a PNG.

Remember a directory once:

```sh
canvas publish-dir '{"dir":"~/Pictures/screenshots"}'
```

`canvas publish-dir` with no payload prints the current directory;
`{"clear":true}` forgets it. The directory is created on first use.

Environment variables:

- `CANVAS_HOME` — state and settings directory (default: `tmpdir()/canvas`,
  where `tmpdir()` honours `TMPDIR`, the same discovery the other plugins use).
- `CANVAS_PUBLISH_DIR` — overrides the remembered publish directory (useful for
  headless runs; `canvas_publish_dir` cannot change it).
- `CANVAS_STAMP` — overrides the timestamp used in generated filenames (mainly
  for deterministic tests).
- `CANVAS_DEBUG` — print stack traces on CLI errors.

## Library use

From a checkout, import the implementation modules directly. The package
currently exports only its plugin entry (`opencode-canvas`) and
`opencode-canvas/tui`.

```js
import { drawOp, read } from "./ops.js";
import { renderAscii } from "./ascii.js";
import { renderScene, encodePng } from "./raster.js";
import { markedNames, markedSummary, pruneMarks, toggleMark } from "./marks.js";

const drawn = await drawOp({ shapes: [{ kind: "circle", cx: 80, cy: 80, r: 40 }] });
console.log(drawn.text);
```

`marks.js` holds the list's bulk-delete marks as pure `Set` transformations
(toggle, prune against the live list, ordered names and a capped dialog
summary). It imports nothing, so the selection logic can be reused or tested
without a terminal.

## Plugin wiring

The server half registers the tools through `ctx.tool.transform`; no
`@opencode/plugin` import is resolved at runtime. Copy the directory into the
runtime plugins directory (the installer does this) and restart. The tools are
also marked `codemode: true`, so they can be called from Code Mode.

Tool calls use the `canvas` permission action; the host's permission policy
decides whether to allow them.

## Tests

```sh
npm test
```

The suite covers scene normalisation and hit testing (including curves,
rotation, gradients, feather and blend modes), ASCII rendering and regions,
raster output, image compositing and PNG encoding, the store's lock/undo
behaviour, settings and publishing, the tool adapters, the CLI, and the canvas
list's mark helpers (`tests/marks.test.mjs`: toggle, idempotence, prune order,
clear and the capped dialog summary).

## Font

The bitmap glyph table in `font.js` is a 1-bit raster derived from
[JuliaMono](https://github.com/cormullion/JuliaMono), renamed **Canvas Mono**
because JuliaMono is a Reserved Font Name. It is licensed under the SIL Open
Font License 1.1; see `FONT-LICENSE.txt` for the full licence and attribution.

Regenerate the table with:

```sh
python3 tools/gen_font.py /path/to/JuliaMono-Regular.ttf > font.js
```
