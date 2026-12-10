import { sqlTime } from './auth.ts';
import { error } from './http.ts';
import { getClientIp, rateLimitSubject } from './ip-guard.ts';

export interface RateLimitRule {
  key: string;
  limit: number;
  windowSec: number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  count: number;
  remaining: number;
  retryAfterSec: number;
}

interface RateLimitRow {
  count: number;
  reset_at: string;
}

function parseSqlUtcMs(sqlTimestamp: string): number {
  const iso = sqlTimestamp.includes('T') ? sqlTimestamp : `${sqlTimestamp.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function secondsUntil(resetAt: string, nowMs: number): number {
  return Math.max(1, Math.ceil((parseSqlUtcMs(resetAt) - nowMs) / 1000));
}

/**
 * Checks whether an existing rate-limit bucket is already exhausted without incrementing it.
 * Useful for failure-counted endpoints such as password sign-in.
 */
export async function isRateLimited(db: D1Database, key: string, limit: number, nowMs = Date.now()): Promise<RateLimitVerdict> {
  const nowStr = sqlTime(nowMs);
  const row = await db
    .prepare('SELECT count, reset_at FROM rate_limits WHERE bucket_key = ? AND reset_at > ?')
    .bind(key, nowStr)
    .first<RateLimitRow>();
  if (!row) return { allowed: true, count: 0, remaining: limit, retryAfterSec: 0 };
  if (row.count >= limit) {
    return { allowed: false, count: row.count, remaining: 0, retryAfterSec: secondsUntil(row.reset_at, nowMs) };
  }
  return { allowed: true, count: row.count, remaining: Math.max(0, limit - row.count), retryAfterSec: 0 };
}

/**
 * Atomically increments a fixed-window bucket in D1 (1 query) and reports whether the request is within limit.
 */
export async function consumeRateLimit(
  db: D1Database,
  rule: RateLimitRule,
  nowMs = Date.now()
): Promise<RateLimitVerdict & { resetAt: string }> {
  const nowStr = sqlTime(nowMs);
  const nextReset = sqlTime(nowMs + rule.windowSec * 1000);
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, count, reset_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
         reset_at = CASE WHEN reset_at <= ? THEN ? ELSE reset_at END
       RETURNING count, reset_at`
    )
    .bind(rule.key, nextReset, nowStr, nowStr, nextReset)
    .first<RateLimitRow>();
  const count = row?.count ?? 1;
  const resetAt = row?.reset_at ?? nextReset;
  const allowed = count <= rule.limit;
  return {
    allowed,
    count,
    remaining: Math.max(0, rule.limit - count),
    retryAfterSec: allowed ? 0 : secondsUntil(resetAt, nowMs),
    resetAt,
  };
}

/** Clears one or more buckets (for example after a successful sign-in). */
export async function clearRateLimits(db: D1Database, keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  await db.batch(keys.map((key) => db.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(key)));
}

// Matched on `reset_at` too, so a slot taken just before a window ends cannot erase a request of the next window.
export async function refundRateLimits(db: D1Database, slots: { key: string; resetAt: string }[]): Promise<void> {
  const refund = db.prepare('UPDATE rate_limits SET count = count - 1 WHERE bucket_key = ? AND reset_at = ? AND count > 0');
  await db.batch(slots.map(({ key, resetAt }) => refund.bind(key, resetAt)));
}

/** Removes expired rate-limit rows. Called from the hourly cron trigger so the table stays tiny on D1 Free. */
export async function pruneExpiredRateLimits(db: D1Database, nowMs = Date.now()): Promise<number> {
  const res = await db.prepare('DELETE FROM rate_limits WHERE reset_at <= ?').bind(sqlTime(nowMs)).run();
  return res.meta.changes;
}

/** Builds a standardized 429 JSON response with Retry-After header. */
export function rateLimitError(retryAfterSec: number, message?: string): Response {
  const wait = Math.max(1, retryAfterSec);
  const text = message ?? `短時間にリクエストが集中しました。${wait}秒ほど待ってから再試行してください。`;
  return error(text, 429, 'RATE_LIMITED', { 'Retry-After': String(wait) });
}

/** The client's part of a rate-limit bucket key: its IPv4 address or its IPv6 /64. */
export function clientRateKey(request: Request): string {
  return rateLimitSubject(getClientIp(request));
}
