export type ShortUrlStatus = 'idle' | 'generating' | 'ready' | 'error'

export interface ShortUrlState {
  status: ShortUrlStatus
  url: string | null
  target: string | null
  error: string | null
}

export const IDLE_SHORT_URL: ShortUrlState = {
  status: 'idle',
  url: null,
  target: null,
  error: null,
}
