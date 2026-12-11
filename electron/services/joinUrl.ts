export function buildJoinUrl(publicUrl: string | null, token: string | null): string | null {
  if (!publicUrl || !token) {
    return null
  }
  try {
    const url = new URL(publicUrl)
    url.searchParams.set('t', token)
    return url.toString()
  }
  catch {
    return null
  }
}
