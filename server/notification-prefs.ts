import { nowSql } from './http.ts';
import type { NotificationMode, RequestBody, UserNotificationPrefRow } from './types.ts';

export const NOTIFICATION_MODES = ['all', 'mentions_only'] as const;
export const NOTIFICATION_TABS = ['active', 'snoozed', 'mentions'] as const;
export type NotificationTab = (typeof NOTIFICATION_TABS)[number];
export const SNOOZE_PRESETS = ['1h', '3h', 'tomorrow', 'clear'] as const;
export type SnoozePreset = (typeof SNOOZE_PRESETS)[number];

/** Default timezone offset in minutes matching Date.prototype.getTimezoneOffset() for Asia/Tokyo (UTC+9). */
const DEFAULT_TZ_OFFSET_MIN = -540;
const MIN_TZ_OFFSET_MIN = -840;
const MAX_TZ_OFFSET_MIN = 840;

export function toSqlUtc(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

export function parseNotificationMode(value: unknown): NotificationMode | null {
  return value === 'all' || value === 'mentions_only' ? value : null;
}

export function parseNotificationTab(value: string | null | undefined): NotificationTab | null {
  if (!value) return 'active';
  return value === 'active' || value === 'snoozed' || value === 'mentions' ? value : null;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** Parses a UTC SQL datetime (`YYYY-MM-DD HH:MM:SS`) or ISO 8601 timestamp with timezone into SQL UTC format. */
export function parseSqlOrIsoUtc(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const sqlMatch = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (sqlMatch) {
    const [, y, m, d, hh, mm, ss] = sqlMatch.map(Number);
    if (!isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) return null;
    const dt = new Date(`${trimmed.replace(' ', 'T')}Z`);
    return Number.isNaN(dt.getTime()) ? null : toSqlUtc(dt);
  }

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(trimmed);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const hh = Number(isoMatch[4]);
    const mm = Number(isoMatch[5]);
    const ss = isoMatch[6] ? Number(isoMatch[6]) : 0;
    if (!isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) return null;
    const dt = new Date(trimmed);
    return Number.isNaN(dt.getTime()) ? null : toSqlUtc(dt);
  }

  return null;
}

export type SnoozeTargetResult = { ok: true; snoozedUntil: string | null } | { ok: false; message: string };

/** Resolves a snooze request body (`preset` or `snoozed_until`) into a SQL UTC timestamp or `null` to clear. */
export function resolveSnoozeTarget(body: RequestBody, now = new Date()): SnoozeTargetResult {
  let tz = DEFAULT_TZ_OFFSET_MIN;
  if (body.tz !== undefined && body.tz !== null && body.tz !== '') {
    const parsedTz = Number(body.tz);
    if (!Number.isInteger(parsedTz) || parsedTz < MIN_TZ_OFFSET_MIN || parsedTz > MAX_TZ_OFFSET_MIN) {
      return { ok: false, message: 'tz は -840 から 840 の整数で指定してください' };
    }
    tz = parsedTz;
  }

  if (body.preset !== undefined && body.preset !== null && body.preset !== '') {
    if (body.preset === 'clear') return { ok: true, snoozedUntil: null };
    if (body.preset === '1h') return { ok: true, snoozedUntil: toSqlUtc(new Date(now.getTime() + 60 * 60 * 1000)) };
    if (body.preset === '3h') return { ok: true, snoozedUntil: toSqlUtc(new Date(now.getTime() + 3 * 60 * 60 * 1000)) };
    if (body.preset === 'tomorrow') {
      const localMs = now.getTime() - tz * 60 * 1000;
      const local = new Date(localMs);
      const tomorrow9amLocalMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1, 9, 0, 0);
      return { ok: true, snoozedUntil: toSqlUtc(new Date(tomorrow9amLocalMs + tz * 60 * 1000)) };
    }
    return { ok: false, message: "preset は '1h', '3h', 'tomorrow', 'clear' のいずれかを指定してください" };
  }

  if ('snoozed_until' in body) {
    if (body.snoozed_until === null || body.snoozed_until === '') return { ok: true, snoozedUntil: null };
    if (typeof body.snoozed_until !== 'string') {
      return { ok: false, message: 'snoozed_until は日時文字列または null で指定してください' };
    }
    const parsed = parseSqlOrIsoUtc(body.snoozed_until);
    if (!parsed) {
      return {
        ok: false,
        message: 'snoozed_until の日時形式が正しくありません（UTC の ISO 8601 または YYYY-MM-DD HH:MM:SS 形式で指定してください）',
      };
    }
    return { ok: true, snoozedUntil: parsed };
  }

  return { ok: false, message: 'preset または snoozed_until を指定してください' };
}

export async function getUserNotificationMode(db: D1Database, userId: number): Promise<NotificationMode> {
  const row = await db
    .prepare('SELECT mode FROM user_notification_prefs WHERE user_id = ?')
    .bind(userId)
    .first<Pick<UserNotificationPrefRow, 'mode'>>();
  return row?.mode === 'mentions_only' ? 'mentions_only' : 'all';
}

export async function setUserNotificationMode(db: D1Database, userId: number, mode: NotificationMode): Promise<NotificationMode> {
  await db
    .prepare(
      `INSERT INTO user_notification_prefs (user_id, mode, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`
    )
    .bind(userId, mode, nowSql())
    .run();
  return mode;
}

export async function isIssueMuted(db: D1Database, issueId: number, userId: number): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS muted FROM issue_notification_mutes WHERE issue_id = ? AND user_id = ?')
    .bind(issueId, userId)
    .first<{ muted: number }>();
  return row !== null;
}

export async function setIssueMute(db: D1Database, issueId: number, userId: number, muted: boolean): Promise<boolean> {
  if (muted) {
    await db
      .prepare('INSERT OR IGNORE INTO issue_notification_mutes (issue_id, user_id, created_at) VALUES (?, ?, ?)')
      .bind(issueId, userId, nowSql())
      .run();
    return true;
  }
  await db.prepare('DELETE FROM issue_notification_mutes WHERE issue_id = ? AND user_id = ?').bind(issueId, userId).run();
  return false;
}

export async function setNotificationSnooze(
  db: D1Database,
  notificationId: number,
  userId: number,
  snoozedUntil: string | null
): Promise<void> {
  if (snoozedUntil === null) {
    await db.prepare('DELETE FROM notification_snoozes WHERE notification_id = ? AND user_id = ?').bind(notificationId, userId).run();
    return;
  }
  await db
    .prepare(
      `INSERT INTO notification_snoozes (notification_id, user_id, snoozed_until, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(notification_id) DO UPDATE SET snoozed_until = excluded.snoozed_until, created_at = excluded.created_at`
    )
    .bind(notificationId, userId, snoozedUntil, nowSql())
    .run();
}

export interface GatherParticipantsInput {
  issueId: number;
  createdBy: number | null;
  assigneeIds?: (number | null | undefined)[];
  explicitNotifyIds?: (number | null | undefined)[];
  mentionedIds?: number[];
}

/**
 * Gathers every stakeholder of an issue so updates and comments do not depend on manual recipient selection:
 * creator, assignees, watchers, prior commenters, explicitly selected users, and mentioned users.
 */
export async function gatherIssueParticipants(
  db: D1Database,
  { issueId, createdBy, assigneeIds = [], explicitNotifyIds = [], mentionedIds = [] }: GatherParticipantsInput
): Promise<number[]> {
  const { results } = await db
    .prepare(
      `SELECT user_id FROM issue_watchers WHERE issue_id = ?
       UNION
       SELECT user_id FROM issue_assignees WHERE issue_id = ?
       UNION
       SELECT user_id FROM issue_ball_holders WHERE issue_id = ? AND user_id IS NOT NULL
       UNION
       SELECT created_by AS user_id FROM issue_comments WHERE issue_id = ? AND created_by IS NOT NULL`
    )
    .bind(issueId, issueId, issueId, issueId)
    .all<{ user_id: number }>();

  const combined = new Set<number>();
  for (const row of results) {
    if (Number.isInteger(row.user_id) && row.user_id > 0) combined.add(row.user_id);
  }
  for (const id of [createdBy, ...assigneeIds, ...explicitNotifyIds, ...mentionedIds]) {
    if (typeof id === 'number' && Number.isInteger(id) && id > 0) combined.add(id);
  }
  return [...combined];
}

export interface FilterNotifiableInput {
  userIds: number[];
  issueId: number | null;
  reason: string;
  reasonFor?: (userId: number) => string | undefined;
}

/**
 * Applies per-issue mutes and per-user notification mode:
 * - Issue mute suppresses every notification for that issue except a direct `@mention` (`reason === 'mention'`).
 * - User `mentions_only` mode suppresses notifications except direct `@mention` (`'mention'`) or direct assignment (`'assign'`).
 */
export async function filterNotifiableUsers(
  db: D1Database,
  { userIds, issueId, reason, reasonFor }: FilterNotifiableInput
): Promise<number[]> {
  if (userIds.length === 0) return [];
  const encodedIds = JSON.stringify(userIds);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT user_id FROM user_notification_prefs
         WHERE mode = 'mentions_only' AND user_id IN (SELECT value FROM json_each(?))`
      )
      .bind(encodedIds),
  ];
  if (issueId !== null) {
    stmts.push(
      db
        .prepare(
          `SELECT user_id FROM issue_notification_mutes
           WHERE issue_id = ? AND user_id IN (SELECT value FROM json_each(?))`
        )
        .bind(issueId, encodedIds)
    );
  }

  const batchRes = await db.batch(stmts);
  const mentionsOnlyUsers = new Set((batchRes[0].results as { user_id: number }[]).map((r) => r.user_id));
  const mutedUsers = new Set(issueId !== null ? (batchRes[1].results as { user_id: number }[]).map((r) => r.user_id) : []);

  return userIds.filter((uid) => {
    const effectiveReason = reasonFor?.(uid) ?? reason;
    if (mutedUsers.has(uid) && effectiveReason !== 'mention') return false;
    if (mentionsOnlyUsers.has(uid) && effectiveReason !== 'mention' && effectiveReason !== 'assign' && effectiveReason !== 'ball') {
      return false;
    }
    return true;
  });
}
