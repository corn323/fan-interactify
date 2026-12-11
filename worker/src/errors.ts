export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export class CloudflareApiError extends Error {
  readonly status: number
  readonly code: string | null

  constructor(status: number, code: string | null) {
    super(`Cloudflare API request failed with status ${status}`)
    this.name = 'CloudflareApiError'
    this.status = status
    this.code = code
  }
}
