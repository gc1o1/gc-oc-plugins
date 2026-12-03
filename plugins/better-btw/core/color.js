// color.js - small, dependency-free colour mixing for theme surfaces.
//
// Themes describe colours as CSS-style hex strings. `mixHex` blends two of
// them so a caller can tint a surface with an accent colour while keeping the
// text on it legible. Anything that is not a hex string (a named colour, an
// `rgb(...)`/`oklch(...)` function, a missing token) yields `null`, and the
// caller is expected to fall back to a theme surface of its own.

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/**
 * Parse `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa` into three 0-255 channels.
 * The alpha byte is accepted and ignored: mixing happens on opaque colours.
 * Returns null for anything else.
 */
function parseHex(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!HEX.test(text)) return null;
  let digits = text.slice(1).toLowerCase();
  if (digits.length === 3 || digits.length === 4) {
    digits = digits
      .slice(0, 3)
      .split("")
      .map((digit) => digit + digit)
      .join("");
  } else {
    digits = digits.slice(0, 6);
  }
  return [
    Number.parseInt(digits.slice(0, 2), 16),
    Number.parseInt(digits.slice(2, 4), 16),
    Number.parseInt(digits.slice(4, 6), 16),
  ];
}

/**
 * Blend `fg` over `bg` in RGB space. `weight` is the share of `fg`: 0 returns
 * `bg`, 1 returns `fg`, values outside [0, 1] are clamped and a non-finite
 * weight is treated as 1. The result is a lowercase `#rrggbb` string, or null
 * when either input is not a supported hex colour.
 */
export function mixHex(fg, bg, weight) {
  const front = parseHex(fg);
  const back = parseHex(bg);
  if (!front || !back) return null;

  let share = typeof weight === "number" ? weight : Number.NaN;
  if (!Number.isFinite(share)) share = 1;
  share = Math.min(1, Math.max(0, share));

  const channels = front.map((channel, index) => {
    const blended = back[index] + (channel - back[index]) * share;
    return Math.round(blended).toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
}
