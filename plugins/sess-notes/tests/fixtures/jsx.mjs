export function jsx(type, props = {}) {
  if (typeof type === "function") return type(props);
  return { type, props };
}

export const jsxs = jsx;
