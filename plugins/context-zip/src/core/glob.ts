// Glob matching for tool names and file paths (protection rules).
// `*` stops at a path separator, `**` crosses separators, `?` matches one
// non-separator character. Matching is case-sensitive and full-string.

const METACHARS_RE = /[\\.^$+{}()|[\]]/g

export function normalizePath(input: string): string {
  return input.replace(/\\/g, "/").trim()
}

export function globToRegExp(pattern: string): RegExp {
  let out = ""
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // `**/` swallows the separator so "**/a" matches "a" too.
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?"
          i += 3
          continue
        }
        out += ".*"
        i += 2
        continue
      }
      out += "[^/]*"
      i += 1
      continue
    }
    if (ch === "?") {
      out += "[^/]"
      i += 1
      continue
    }
    out += ch.replace(METACHARS_RE, "\\$&")
    i += 1
  }
  return new RegExp(`^${out}$`)
}

export function patternMatches(path: string, pattern: string): boolean {
  if (!pattern) return false
  return globToRegExp(normalizePath(pattern)).test(normalizePath(path))
}

export function matchesAnyGlob(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => patternMatches(path, pattern))
}

/** Tool names may be exact entries or globs (anything containing * or ?). */
export function isNameProtected(name: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (!pattern) continue
    if (!/[*?]/.test(pattern)) {
      if (pattern === name) return true
      continue
    }
    if (patternMatches(name, pattern)) return true
  }
  return false
}
