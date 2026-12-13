/** Fixed-window counter keyed by caller (IP, device, etc). */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly limit: number, private readonly windowMs: number) {}

  /** Returns true if the call is allowed. */
  take(key: string): boolean {
    const now = Date.now();
    const cur = this.hits.get(key);
    if (!cur || cur.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      this.gc(now);
      return true;
    }
    cur.count++;
    return cur.count <= this.limit;
  }

  /** Record a failure without consuming an allowance check. */
  blocked(key: string): boolean {
    const cur = this.hits.get(key);
    return !!cur && cur.resetAt > Date.now() && cur.count >= this.limit;
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  private gc(now: number): void {
    if (this.hits.size < 5000) return;
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }
}
