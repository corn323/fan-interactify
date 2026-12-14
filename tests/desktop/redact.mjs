// Secret redaction for everything written to E2E failure artifacts.
// Diagnostics must never leak per-run relay secrets or join/host tokens:
// env values are replaced by presence only, JSON token fields are masked
// keeping their key names, and token-bearing URL query params are masked.
export const SECRET_ENV_KEYS = [
  'FAN_E2E_INTERNAL_SECRET', 'FAN_E2E_CREDENTIAL_SECRET',
  'RELAY_INTERNAL_SECRET', 'RELAY_CREDENTIAL_SECRET',
  'FAN_INTERACTIFY_RELAY_HOST_KEY',
]

export function redact(text) {
  let out = String(text)
  for (const key of SECRET_ENV_KEYS) {
    const v = process.env[key]
    if (v) out = out.split(v).join('***')
  }
  out = out.replace(/([?&](?:t|token|credential)=)[^&\s"']+/gi, '$1***')
  out = out.replace(/"(hostToken|joinToken)"\s*:\s*"[^"]*"/g, '"$1":"***"')
  return out
}
