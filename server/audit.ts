import { nowSql } from './http.ts';
import type { AuthUser } from './types.ts';

/** Every category an audit log row can carry, with the label the audit log screen and its CSV show. */
export const AUDIT_CATEGORIES = [
  { id: 'auth', label: '認証' },
  { id: 'security', label: 'セキュリティ' },
  { id: 'user', label: 'ユーザー' },
  { id: 'org', label: '組織設定' },
  { id: 'space', label: 'スペース' },
  { id: 'project', label: 'プロジェクト' },
  { id: 'issue', label: '課題' },
  { id: 'wiki', label: 'Wiki・ドキュメント' },
  { id: 'file', label: 'ファイル' },
  { id: 'git', label: 'Git' },
  { id: 'team', label: 'チーム' },
  { id: 'webhook', label: 'Webhook' },
  { id: 'import', label: 'インポート' },
  { id: 'ai', label: 'AI' },
  { id: 'general', label: 'その他' },
] as const;

export type AuditCategory = (typeof AUDIT_CATEGORIES)[number]['id'];

export interface AuditLogInput {
  user?: Pick<AuthUser, 'id' | 'name' | 'email'> | null;
  action: string;
  category?: string;
  target?: string;
  details?: Record<string, unknown>;
  request?: Request | null;
}

// Rows are kept for good and anyone can add one (a failed sign-in records the login typed), so free text is cut to this.
export const AUDIT_TEXT_MAX_LENGTH = 512;

// The audit log list reads these columns through SQLite's substr, which stops at a NUL. A cut between the two
// halves of an emoji would leave a lone surrogate, which D1 stores as invalid UTF-8.
function cut(text: string): string {
  return text
    .replaceAll('\0', '\u{FFFD}')
    .slice(0, AUDIT_TEXT_MAX_LENGTH)
    .replace(/[\uD800-\uDBFF]$/, '');
}

/** "City, CC" from the edge data Cloudflare attaches to a request, or '' when the request carries none. */
export function requestLocation(request: Request | null): string {
  const cf = request?.cf;
  if (!cf) return '';
  return [cf.city, cf.country].filter((part) => typeof part === 'string' && part !== '').join(', ');
}

export async function recordAuditLog(
  db: D1Database,
  { user = null, action, category = 'general', target = '', details = {}, request = null }: AuditLogInput
): Promise<void> {
  try {
    const ip = request?.headers.get('CF-Connecting-IP') || request?.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() || '127.0.0.1';
    await db
      .prepare(
        `INSERT INTO audit_logs (actor_id, actor_name, actor_email, action, category, target, details_json, ip_address, user_agent, location, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        user?.id || null,
        cut(user?.name || 'System'),
        cut(user?.email || ''),
        cut(action),
        cut(category),
        // Some callers pass a request field as is, so the target can be a number (AI chat's projectKey).
        cut(String(target)),
        JSON.stringify(details),
        ip,
        cut(request?.headers.get('User-Agent') ?? ''),
        requestLocation(request),
        nowSql()
      )
      .run();
  } catch (err) {
    console.error('Failed to record audit log:', err);
  }
}
