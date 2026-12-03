export function createSignal(initial) {
  let value = initial;
  return [
    () => value,
    (next) => {
      value = typeof next === "function" ? next(value) : next;
    },
  ];
}

export const createMemo = (fn) => fn;

// The harness drives the dialog directly; component teardown is explicit in
// tui.js (closeDialog/hostClosed), so cleanup callbacks are only collected.
const cleanups = [];
export function onCleanup(fn) {
  cleanups.push(fn);
}
export function runCleanups() {
  for (const fn of cleanups.splice(0)) fn();
}
