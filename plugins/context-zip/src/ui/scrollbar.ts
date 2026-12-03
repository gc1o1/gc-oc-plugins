
// Scrollbar chrome for the TUI dialogs — the "there are more rows below"
// affordance of every list window.
//
// The host's ScrollBarRenderable manages its own visibility: while nobody
// touches `visible`, it shows itself exactly when the content overflows the
// viewport (scrollSize > viewportSize) and hides when everything fits
// (@opentui/core recalculateVisibility).  Assigning `visible` flips it into
// manual-visibility mode and pins it there — an explicit `visible: false` is
// how the overflow indicator ended up hidden forever.  So this chrome must
// never carry a `visible` key; tests/context-zip-scrollbar.test.ts pins that.
//
// SCROLLBAR_COLS is the layout budget the rail can take from the scrollbox
// interior when it appears; row text is planned that much narrower so wrapped
// descriptions and clipped lines never run under it.

export const SCROLLBAR_COLS = 2

/** Slim overflow rail: track + thumb, no end arrows. */
export function scrollbarChrome(): { showArrows: boolean } {
  return { showArrows: false }
}
