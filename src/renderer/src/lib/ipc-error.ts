// The user-facing text of a rejected `window.api.*` call (#781). Electron wraps
// a main-side throw as "Error invoking remote method '<channel>': <name>: <msg>";
// the wrapper and a bare "Error: " after it are dropped, and a named error
// (`TypeError: …`) keeps its name.
export function ipcErrorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '')
}
