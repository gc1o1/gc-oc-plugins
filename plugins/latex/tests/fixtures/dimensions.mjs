export let calls = 0;
export function useTerminalDimensions() { calls += 1; return () => ({ width: 120, height: 34 }); }
