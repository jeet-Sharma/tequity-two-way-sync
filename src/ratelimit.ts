/**
 * One budget that everything we send comes out of: updates, creates, retries and
 * the reconciliation sweep's reads. The brief counts retries against the cap, so
 * a limiter that only counted first attempts would break it silently.
 *
 * A sliding window of send times. No dependency, about 30 lines.
 */
export class RateLimiter {
  readonly perSecond: number
  private recent: number[] = []       // timestamps of the last second's takes
  private taken = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private waiting: Array<() => void> = []

  constructor(perSecond: number) {
    if (perSecond <= 0) throw new Error('perSecond must be positive')
    this.perSecond = perSecond
  }

  /** Resolves when a token is free. Callers are served in the order they arrived. */
  take(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.waiting.push(resolve)
      this.pump()
    })
  }

  used(): number { return this.taken }

  /** Tests and the demo call this so a pending timer cannot hold the process open. */
  stop(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
  }

  private pump(): void {
    const now = Date.now()
    this.recent = this.recent.filter((t) => now - t < 1000)

    while (this.waiting.length > 0 && this.recent.length < this.perSecond) {
      this.recent.push(now)
      this.taken += 1
      this.waiting.shift()!()
    }

    if (this.waiting.length > 0 && !this.timer) {
      const freeIn = Math.max(1, 1000 - (now - this.recent[0]))
      this.timer = setTimeout(() => { this.timer = null; this.pump() }, freeIn)
    }
  }
}
