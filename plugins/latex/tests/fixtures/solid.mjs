export function createSignal(initial) {
  let value = initial;
  return [() => value, (next) => { value = typeof next === "function" ? next(value) : next; }];
}
export const createMemo = (fn) => fn;
export const onCleanup = () => {};
export function Show(props) {
  if (!props.when) return null;
  return typeof props.children === "function" ? props.children() : props.children;
}
export function For(props) { return (props.each ?? []).map((item, i) => props.children(item, () => i)); }
