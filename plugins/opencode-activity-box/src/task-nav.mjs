// Pure planning for sidebar task paging (the < > >> buttons and the
// ctrl+pageup/ctrl+pagedown keys): WHICH task the sidebar should show and
// how to move the host's conversation onto that task's prompt.
//
// Why planning is needed at all: the host's user-message navigation is
// relative to its own hidden "current message" anchor (opencode 2.0.28
// session view — ya()/Nr()/Zr(): one keypress moves exactly one prompt from
// wherever the CONVERSATION is, and with no anchor set it falls back to
// viewport geometry, picking the first prompt above/below the scroll
// position).  A plugin cannot observe that anchor, so mirroring it with an
// independent counter drifts — most visibly after `>>` (session.last leaves
// the view unanchored at the bottom, so the next "previous user message"
// lands on the NEWEST prompt while the sidebar steps to the second-newest —
// off by exactly one whenever the last reply is taller than the viewport,
// which is the "it gets confused sometimes" report) and after any
// navigation the plugin did not itself drive (alt+end, /timeline jumps,
// session.first, scrolling, or a plugin reload flipping keymap layer order
// so the native cli.json bind handles ctrl+pgup without the sidebar).
//
// Instead every navigation is ABSOLUTE and self-healing: anchor the host at
// its last prompt (session.messages_last_user sets the anchor), then step
// back one prompt per gap (session.message.user.previous) until the target
// task's prompt is the anchor.  Both views land on the same task by
// construction; after any drift the next press snaps the conversation back
// to the task the sidebar shows (bounds presses resync instead of silently
// doing nothing).  Stepping counts only prompts the host can stop at —
// user messages with non-empty text, its ya() candidate filter — which is
// what `hasText` (taskTurns) marks on each turn.
//
// All functions here are pure: the tui layer supplies the command dispatch.

// Host commands the walk is built from (session view command ids).
export const NAV_ANCHOR_COMMAND = "session.messages_last_user"
export const NAV_PREVIOUS_COMMAND = "session.message.user.previous"
export const NAV_NEXT_COMMAND = "session.message.user.next"

/**
 * Plan one task-page press.
 *
 * `turns` — taskTurns() output, chronological (oldest first), each
 *   { turn, prompt, time, hasText }.
 * `session` — the session whose conversation is being moved; the pin in
 *   `state` only counts while it belongs to the same session (turn numbers
 *   are per-session, so a pin left over from another session is treated as
 *   follow-latest).
 * `state` — { sessionID, turn } sidebar pin, turn 0 = follow the latest task.
 * `step` — -1 for the previous task, +1 for the next.
 *
 * Returns { fallback: true } when there is no plugin data at all (the
 * caller keeps the plain native jump), otherwise:
 *   { state, target, follow, back, resync }
 *     state   — the pin to store afterwards (turn 0 = follow latest)
 *     target  — the turn entry the sidebar shows and the walk aims at
 *     follow  — the target is the latest task
 *     back    — how many NAV_PREVIOUS_COMMAND steps after one
 *               NAV_ANCHOR_COMMAND land on the target's prompt, or null
 *               when no prompt in the session is stoppable
 *     resync  — the step ran off a bound; the plan snaps back onto the
 *               current task instead of moving
 */
export function planNav(turns, session, state, step) {
  const list = Array.isArray(turns) ? turns : []
  const fresh = { sessionID: session ?? null, turn: 0 }
  if (list.length === 0) return { fallback: true, state: fresh }
  // Pin healing: a pin from another session or naming a turn this session
  // does not have falls back to follow-latest.
  let pinned = state?.sessionID === (session ?? null) ? state.turn || 0 : 0
  const at = pinned > 0 ? list.findIndex((t) => t?.turn === pinned) : -1
  if (pinned > 0 && at < 0) pinned = 0
  // While following, < starts from the newest task (which is on screen).
  const from = pinned > 0 ? at : list.length - 1
  const landed = from + step
  const inBounds = landed >= 0 && landed < list.length
  const index = inBounds ? landed : from
  const target = list[index]
  const follow = target.turn === list[list.length - 1].turn
  // Walk plan: anchor at the host's last stoppable prompt, then one
  // previous-prompt step per gap. Prompts without text cannot anchor (the
  // host never stops there), so the walk aims at the closest stoppable
  // prompt at or before the target.
  const stoppable = []
  for (let i = 0; i < list.length; i++) if (list[i]?.hasText) stoppable.push(i)
  let back = null
  if (stoppable.length > 0) {
    let anchor = stoppable[0]
    for (const i of stoppable) if (i <= index) anchor = i
    back = stoppable.length - 1 - stoppable.indexOf(anchor)
  }
  return {
    fallback: false,
    state: { sessionID: session ?? null, turn: follow ? 0 : target.turn },
    target,
    follow,
    back,
    resync: !inBounds,
  }
}

/**
 * Where the sidebar's shown task sits in the session — the `Activity (n/m)`
 * title count. `turns` is taskTurns() output (one entry per user message,
 * 1-based) and `turn` the shown task's turn number. Returns `{ task, total }`
 * with `task` 0 when the turn is not one of the session's tasks (nothing
 * invented to display) and `total` the session's task count.
 */
export function taskPosition(turns, turn) {
  const list = Array.isArray(turns) ? turns : []
  const at = list.findIndex((entry) => entry?.turn === turn)
  return { task: at >= 0 ? turn : 0, total: list.length }
}
