/**
 * Ordered buffer for remote ICE candidates that arrive before the peer has a
 * remote description. Both the Electron WebRTC preload and the main-process
 * agent use it so the two sides behave identically.
 */
export class IceCandidateQueue<T> {
  private items: T[] = []

  constructor(private readonly maxItems: number = Number.POSITIVE_INFINITY) {}

  get size(): number {
    return this.items.length
  }

  push(candidate: T): void {
    this.items.push(candidate)
    // A peer that never reaches a remote description must not grow the queue
    // without bound; keep the newest candidates.
    if (this.items.length > this.maxItems) {
      this.items.splice(0, this.items.length - this.maxItems)
    }
  }

  /** Returns everything buffered so far, in arrival order, and empties the queue. */
  drain(): T[] {
    const items = this.items
    this.items = []
    return items
  }

  clear(): void {
    this.items = []
  }
}
