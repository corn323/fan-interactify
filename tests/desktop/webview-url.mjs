// Strict check for the embedded Tauri frontend origin. Uses real URL
// parsing and an exact hostname comparison — a loose prefix match would
// also accept look-alike hosts such as tauri.localhost.evil.example.
export function isTauriFrontendUrl(u) {
  if (typeof u !== 'string' || u.length === 0) return false
  let parsed
  try {
    parsed = new URL(u)
  } catch {
    return false
  }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    && parsed.hostname === 'tauri.localhost'
}
