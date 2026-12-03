
// Hover-to-select guard for the list windows (selector-jump hunt
// 2026-10-21, context-zip-tui.log in OpenCode's temp directory). The host re-dispatches
// hover when the content under a PARKED pointer changes: every keepVisible
// scroll fired a synthetic onMouseOver 10-17ms later, and the row handler's
// unguarded setSel threw the selection off the row just revealed by
// pin-top/pin-bottom back onto whatever sat under the mouse ("my cursor is
// thrown back near the middle of the UI").  Real pointer motion is the only
// legitimate reason to re-target the selection, so a hover whose (x, y) is
// unchanged from the previous one is the content moving, not the pointer.
//
// Three cases stay denied by design:
//  - the FIRST hover of a dialog (no prior position): the dialog can appear
//    under a parked pointer and greet it with a synthetic over;
//  - events without finite coordinates: fail safe, never steal;
//  - anything within a short quiet window after our own scrollTop writes
//    (scrolled()): the one synthetic re-target coordinates cannot catch —
//    the first after a scroll, before any real hover has been seen.

export interface HoverGuard {
  /** True when this hover event should re-target the selection. */
  hover(x: number, y: number): boolean
  /** Suppress re-targets briefly after we scrolled the list ourselves. */
  scrolled(): void
}

const QUIET_MS = 150

export function hoverGuard(now: () => number = Date.now): HoverGuard {
  let last: { x: number; y: number } | undefined
  let quietUntil = 0
  return {
    hover(x: number, y: number): boolean {
      const point = Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined
      const moved = last !== undefined && point !== undefined && (point.x !== last.x || point.y !== last.y)
      last = point
      return moved && now() >= quietUntil
    },
    scrolled(): void {
      quietUntil = now() + QUIET_MS
    },
  }
}
