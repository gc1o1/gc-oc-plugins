# better-btw

A small side conversation for the OpenCode v2 TUI.

`/bbtw` opens a side thread that can see the current session, uses the current
model, and keeps its answers out of the parent conversation. Each session can
have several side threads: they are kept in memory, and `[`/`]` (or the header
counter) steps between them. Nothing from a side thread is appended to the
parent history.

This is the native `/btw` idea with one addition: the answer is not a dead end; you can reply to it.

## Install

The plugin lives with the other OpenCode plugins:

```
~/.config/opencode/plugins/better-btw
```

OpenCode loads it from the plugin directory on the next start. It has no runtime
dependencies beyond the OpenCode TUI packages already used by the host.

## Usage

```
/bbtw Why is this test flaky?
```

The question runs in the background with full session context and the current
model. When it finishes, the answer opens in the side panel (the half-screen
layout), which is the preferred presentation; the inline composer stays docked
below the thread, so the last answer remains visible while you type the next
question. Fullscreen is only a compatibility fallback for a host that cannot
open a side panel.

If this session already has side threads, a later `/bbtw` appends the new
question to the newest one instead of starting another:

```
/bbtw Why is the retry loop bounded?
```

The thread keeps its earlier questions and answers, so later questions can
refer back to them. Use `[`/`]` or the header counter to read an older thread;
follow-ups go to the thread you are viewing.

```
/bbtw
```

opens the side panel for the current session. If threads already exist, the
newest is restored from memory read-first; older ones stay available through
the history controls. If not, the panel opens with an empty inline composer.

The palette also has:

- `Open side conversation`
- `Ask in side conversation…`

Both open the newest thread when one exists; the thread and its inline
composer share the panel, with the composer docked at the bottom.

## Follow-ups

The panel opens read-first: the visible thread is shown and the composer is not
focused, so letters stay inert until you mean to type. Press `f` (or click the
composer) to enter edit mode. While you are typing, the `c`, `f`, `n` and `r`
shortcuts are disabled, so they are ordinary characters in your question.
Enter submits, Shift+Enter inserts a newline, and `Esc` leaves edit mode
without closing the panel. Submitting clears and blurs the composer and keeps
the question and answer visible.

The follow-up goes to the thread you are viewing, using the same session
context. Earlier questions and answers in that thread are included so short
follow-ups have a referent.

`/bbtw <question>` is equivalent to a follow-up on the newest thread, even when
the panel is showing an older one.

## Automatic retry

A session aside that comes back with no text is retried once automatically.
The retry repeats the exact original request - for a follow-up, the same prior
Q/A context and new question - and appends a plain-prose instruction to answer
the question above without calling any tools. Both calls belong to the same
turn, and the finished answer's token and cost figures are summed across them.
If the retry is also empty, the turn fails with `The model returned an empty
answer again after an automatic retry.` Network errors, timeouts, cancellation
and the explicit live path are never retried; frozen asides also stay
single-shot.

## Starting fresh

`n` (or the `New` button) starts another side conversation for the current
session when at least one thread exists and no aside for the session is busy.
The panel hides the stored threads while you type the first question; that
question is sent with `askSession` against the live session rather than
continued as a follow-up (`followUpSession`). The previous threads are kept:
once the ask succeeds, the new thread appears as the newest card and the old
ones remain reachable with `[`/`]`. A failure leaves the previous threads and
your draft intact. Closing the panel without submitting discards the fresh
start and returns to the stored threads. While the panel is fresh its header
reads `New side conversation`. This is panel-local UI state; it is not a
persisted setting and does not add model or context controls.

Because `askSession` cancels same-scope jobs, `New` is disabled while any aside
for this session is queued or asking, not only the visible one.

## Model and context

There is no model picker. Every question uses the current session model, just
like native `/btw`.

The side request receives the current session context. That can include tool
output, file contents and earlier conversation, so treat a side question with
the same care as a normal turn. The context is read by the host's live
generation route; the plugin does not copy messages into the parent prompt and
never mutates the parent session. The panel states this in one static line:
`Full session context · transient · like /btw`.

The side threads are transient. Every thread's questions and answers are held
in memory for the life of the TUI process and are not written to disk; the
history is cleared by `/reload` or a host restart. Nothing is appended to the
parent conversation, and there are no receipts.

## Status and UX

There is no footer slot or footer status text. The panel itself shows the
thread state: `Queued…`, `Thinking…`/`Stopping…`, `Stopped.` or the failed
turn's error. An asking turn counts elapsed time (`Thinking… 12s`), refreshed
once a second while it runs.

Every prompt has an accent `You` label above its accent text; every
reply has a muted `Aside` label above normal base Markdown. The labels, weight
and spacing keep the two roles distinct without relying on colour alone. A
finished reply's `Aside` label also carries its measured duration and, when the
host reports them, tokens and cost, for example `Aside · 3.2s · 120 tokens ·
$0.0200`; missing figures are omitted, never estimated.

Each side of the exchange also sits on its own full-width background band: the
prompt is tinted from the accent colour over the panel background, and the
reply uses the theme's raised surface. A theme whose colours are not hex values
cannot be blended, so the panel falls back to the theme's elevated surface
tokens and stays legible instead of placing a bright accent behind the text.

In the thread view:

Read mode (the composer is not focused):

- `f` enter edit mode and write
- `c` copy the latest ready answer
- `r` retry the latest failed or cancelled turn (re-runs the stored request; no
  new turn)
- `n` start a fresh side conversation (only when a thread exists and no aside
  for the session is running)
- `d` arm deletion of the viewed aside; press `d` again to confirm (refused
  while it is queued or running; a confirmed deletion is immediate and has no
  undo)
- `[` open the older aside (when more than one exists)
- `]` open the newer aside (when more than one exists)
- `Esc` close the panel

Edit mode (the composer is focused):

- Enter submit
- Shift+Enter newline
- `Ctrl+D` delete the character ahead of the caret
- `Ctrl+F` move the caret right
- `Esc` leave edit mode and keep the panel open

The action row mirrors these operations with the mouse. Each button carries
its shortcut in muted text: `Write f`, `Copy c`, `New n` and `Ask enter`,
matching the mode. In read mode the row is `Write`, `Copy`, `New`, `Delete`
and, while a turn is active, `Stop`; `Delete` carries `d`, and while deletion
is armed the button reads `Confirm delete` (still keyed `d`). A failed turn's
`Retry` button carries `r`. In edit mode the first button is `Ask`
(`Asking...` while submitting), followed by `Copy` and, while a turn is
active, `Stop`; `Copy` shows no shortcut there because `c` is an ordinary
character while typing. `Stop` has no shortcut, so it is a plain button. `New`
is disabled while any aside for the session is queued or asking. There is no
separate hint row, so the footer no longer repeats the same actions; `Esc`
stays in the header and leaves edit mode, or closes the panel when the composer
is not focused.

When more than one aside exists, the header also shows `[ n/m ]` between the
title and `esc`. The counter is in creation order, so the newest thread reads
n/n; the brackets are clickable and match the read-mode `[`/`]` keys, and an
end with nowhere to go is hidden.

`d` (or the footer `Delete d` button) starts a two-step delete of the viewed
aside. The first press arms it and shows `Press d again to delete this side
conversation.`; a second `d` (or clicking `Confirm delete`) deletes it. Any
other reader action, navigation, editing, or a refused delete disarms it. It is
refused with `This side conversation is still running.` while that aside is
queued or running, and a confirmed deletion is immediate with no undo. After
deletion the panel shows the thread that took the deleted slot - the next newer
one when there is one, otherwise the previous older one, otherwise the empty
thread view. Deleting the last thread leaves the blank panel, where asking a
new question starts a new aside.

`Ctrl+D` and `Ctrl+F` are global bindings outside the composer (exit and pin).
Edit mode hands exactly those two keys back to the composer's own textarea
actions, so the rest of the textarea's native editing keys - arrows, Home/End,
`Ctrl+A`/`Ctrl+E`, `Ctrl+U`/`Ctrl+K`/`Ctrl+W`, selection and undo/redo - behave
normally while you type.

`Copy` asks the host to copy the latest ready answer and reports `Copy
requested` only after the host accepts it. If the clipboard is unavailable it
says `Clipboard unavailable`. A failed turn has its own `Retry r` button, and
`r` retries the latest failed or cancelled turn from read mode.

The composer is one textarea docked at the bottom of the thread, with the
thread visible above it. `Ask` is disabled while the field is empty, while a
request is being submitted, or while the thread still has an active turn.
`Write` is always available in read mode. Typed text is kept while you scroll
or read the thread and is cleared only after a successful submission.

## Limits

- Side threads are kept per session in memory, oldest first. There is no
  one-thread limit: `New` adds a thread without deleting the previous ones, and
  `[`/`]` (or the header counter) steps through them. The newest thread is
  shown by default.
- `New` is disabled while any side turn for the session is queued or running;
  a new thread would cancel the running one. Asking in the viewed thread is
  refused with `This side conversation is still running.` only while that
  thread itself has a queued or running turn. Asking on another idle thread
  queues the question behind the active one, and `/bbtw <question>` continues
  the newest thread under the same rule. Refusals happen before any store
  change.
- The store keeps at most 20 cards in memory across sessions, 100 turns per
  card and 64 KiB per answer. When it is full, the oldest non-active card may
  be recycled; a session with no thread yet needs capacity, and the oldest idle
  card from another session is evicted first. If none is safe to remove, the
  ask is refused with `Too many side conversations.` The question is validated
  before this eviction, so an invalid question never costs another thread.
- A failed follow-up stays as a failed turn in the visible thread; `Retry r`
  re-runs it. After a failed or cancelled turn you may ask a new question again
  (it becomes a new turn), and `r` retries the latest failed or cancelled turn;
  only queued or asking turns refuse a follow-up. The earlier answers remain
  visible because no card is deleted.
- A follow-up carries up to 20 earlier turns and 128 KiB of prior context.
  Each earlier answer contributes at most 4 KiB and is marked when clipped.
  The thread itself keeps up to 100 turns; only the prompt context is bounded,
  so a long dialogue never sends an ever-growing request.
- Answers longer than the retained limit are clipped and marked as clipped.
- Closing the panel does not cancel work; a running turn keeps going. If it
  finishes or fails while the panel is closed and that same session is still
  active, a toast shows a one-line preview of the outcome (up to 160 bytes). The
  toast never fires for another session, and it is suppressed while the panel is
  open.
- There is no plugin-imposed timeout on an answer; use `Stop` to cancel. The
  provider or the network may still time out.
- The panel is transient UI: its thread history lives only in this process and
  is never written to disk.

## Development

```
npm test
```

The tests cover the core store, controller, prompt handling, theme colour
blending, the in-memory aside history helpers, host adapter and the composer
key bridge.
The TUI layer is intentionally thin: it registers the command, renders the
panel and forwards user intentions to the controller.

```
node --check tui.js
node --test tests/*.test.mjs
```
