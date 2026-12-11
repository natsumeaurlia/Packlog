import { parseCookies, error, nowSql } from './http.ts';
import { checkIpRestriction, evaluateIpRestriction } from './ip-guard.ts';
import { ssoReady } from './sso.ts';
import { constantTimeEqual } from './totp.ts';
import type { AuthUser, Env, OrgSettingsRow, SessionRow, UserRole } from './types.ts';

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const arr = new Uint8Array(hex.length / 2);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return arr;
}

export function randomHex(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return toHex(arr);
}

export async function sha256Hex(str: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(str));
  return toHex(digest);
}

/** A new personal API key: `pk_` and 40 hex digits. */
export const newApiKey = (): string => `pk_${randomHex(20)}`;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomHex(16);
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: fromHex(salt),
      iterations: 60000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return `pbkdf2_sha256$${salt}$${toHex(bits)}`;
}

const NO_PASSWORD_HASH = `pbkdf2_sha256$${'0'.repeat(32)}$${'0'.repeat(64)}`;

export async function verifyPassword(password: string, storedHash: string | null | undefined): Promise<boolean> {
  if (!storedHash?.startsWith('pbkdf2_sha256$')) {
    // An unknown or password-less account takes as long to refuse as a wrong password, so timing does not reveal which accounts exist.
    await verifyPassword(password, NO_PASSWORD_HASH);
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: fromHex(salt),
      iterations: 60000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return constantTimeEqual(toHex(bits), expectedHex);
}

export async function verifyHmacSha256(
  secret: string | null | undefined,
  payloadText: string,
  signatureHeader: string | null | undefined
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  const sigHex = signatureHeader.replace(/^sha256=/, '').trim();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(payloadText));
  return constantTimeEqual(toHex(mac), sigHex);
}

export type AuthMethod = SessionRow['auth_method'];

/** A moment in the `YYYY-MM-DD HH:MM:SS` UTC form the database stores times in. */
export function sqlTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/** The organization's account-security settings, clamped to the ranges the organization settings screen offers. */
export interface AccountPolicy {
  passwordMinLength: number;
  sessionTimeoutDays: number;
  requireMfa: boolean;
  /** SSO is on, complete and enforced: only admins may still sign in with a password, as the break-glass path. */
  ssoEnforced: boolean;
}

function clampSetting(value: number | null | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export type PolicyOrgRow = Pick<
  OrgSettingsRow,
  | 'password_min_length'
  | 'session_timeout_days'
  | 'require_mfa'
  | 'sso_enabled'
  | 'sso_enforce'
  | 'sso_issuer'
  | 'sso_login_url'
  | 'sso_token_url'
  | 'sso_client_id'
>;

export function accountPolicyFromOrg(org: PolicyOrgRow | null | undefined): AccountPolicy {
  return {
    passwordMinLength: clampSetting(org?.password_min_length, 6, 32, 8),
    sessionTimeoutDays: clampSetting(org?.session_timeout_days, 1, 365, 30),
    requireMfa: !!org?.require_mfa,
    ssoEnforced: ssoReady(org) && !!org.sso_enforce,
  };
}

export async function accountPolicy(db: D1Database): Promise<AccountPolicy> {
  const org = await db
    .prepare(
      `SELECT password_min_length, session_timeout_days, require_mfa,
              sso_enabled, sso_enforce, sso_issuer, sso_login_url, sso_token_url, sso_client_id
         FROM org_settings WHERE id = 1`
    )
    .first<PolicyOrgRow>();
  return accountPolicyFromOrg(org);
}

/** Whether a user of `role` must sign in through SSO instead of with a password. */
export function passwordSignInBlocked(policy: Pick<AccountPolicy, 'ssoEnforced'>, role: UserRole): boolean {
  return policy.ssoEnforced && role !== 'admin';
}

export function ssoRequiredError(): Response {
  return error('組織の設定により、シングルサインオン（SSO）でログインしてください。', 403, 'SSO_REQUIRED');
}

/** The 400 answer for a password shorter than the organization's minimum, or null when it is long enough. */
export async function passwordPolicyError(db: D1Database, password: string): Promise<Response | null> {
  const { passwordMinLength } = await accountPolicy(db);
  if (password.length >= passwordMinLength) return null;
  return error(`パスワードは${passwordMinLength}文字以上で入力してください`, 400, 'PASSWORD_TOO_SHORT');
}

export interface NewSession {
  token: string;
  expires: string;
  /** `Set-Cookie` value whose Max-Age matches the session's lifetime. */
  cookie: string;
}

/** Starts a session that lasts the organization's session timeout. */
export async function createSession(db: D1Database, userId: number, authMethod: AuthMethod = 'password'): Promise<NewSession> {
  const { sessionTimeoutDays } = await accountPolicy(db);
  const maxAgeSec = sessionTimeoutDays * 24 * 60 * 60;
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const expires = sqlTime(Date.now() + maxAgeSec * 1000);
  await db
    .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, auth_method) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, userId, expires, authMethod)
    .run();
  return { token, expires, cookie: sessionCookieHeader(token, maxAgeSec) };
}

export function sessionCookieHeader(token: string, maxAgeSec: number): string {
  return `tasklog_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

function presentedToken(request: Request): string {
  return (
    new URL(request.url).searchParams.get('apiKey') ||
    request.headers.get('X-API-Key') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim()
  );
}

/** The session token a request presents: the session cookie, or a bearer / `apiKey` value that is not an API key. */
function sessionTokenFrom(request: Request): string {
  const presented = presentedToken(request);
  return parseCookies(request).tasklog_session || (presented && !presented.startsWith('pk_') ? presented : '');
}

/**
 * A 403 when the request presents a personal API key, else null. API keys are managed only from a signed-in
 * session, so a key that leaks cannot read the user's other keys or issue itself a replacement that never expires.
 */
export function refuseApiKey(request: Request): Response | null {
  if (!presentedToken(request).startsWith('pk_')) return null;
  return error('APIキーの確認・発行・削除は、ログインした画面の「個人設定 > APIの設定」から行ってください。', 403, 'SESSION_REQUIRED');
}

/** SHA-256 hash of the request's session token, or null when no session credential is presented. */
export async function sessionTokenHash(request: Request): Promise<string | null> {
  const token = sessionTokenFrom(request);
  return token ? sha256Hex(token) : null;
}

/** The live session of `userId` the request presents, or null when it signed in with an API key instead. */
export async function requestSession(
  request: Request,
  db: D1Database,
  userId: number
): Promise<Pick<SessionRow, 'id' | 'auth_method'> | null> {
  const hash = await sessionTokenHash(request);
  if (!hash) return null;
  return db
    .prepare("SELECT id, auth_method FROM sessions WHERE token_hash = ? AND user_id = ? AND expires_at > datetime('now')")
    .bind(hash, userId)
    .first<Pick<SessionRow, 'id' | 'auth_method'>>();
}

export interface RequestGateResult {
  ipCheck: { allowed: boolean; clientIp?: string };
  user: AuthUser | null;
  mfaSetupRequired: boolean;
}

/**
 * Resolves IP restriction, authenticated user, and forced-MFA enrolment gate in 1 D1 query (or 1 batch for API keys)
 * instead of 3 separate queries per API request.
 */
export async function resolveRequestGate(
  request: Request,
  env: Pick<Env, 'DB'>,
  { checkIp }: { checkIp: boolean }
): Promise<RequestGateResult> {
  const apiKey = presentedToken(request);

  if (apiKey && apiKey.startsWith('pk_')) {
    const now = nowSql();
    const [orgRes, keyRes] = await env.DB.batch([
      env.DB.prepare('SELECT ip_restriction_enabled, allowed_ips_json FROM org_settings WHERE id = 1'),
      env.DB.prepare(
        `SELECT k.id AS key_id, u.id, u.user_id, u.email, u.name, u.role, u.avatar_color, u.avatar_url, u.created_at
         FROM api_keys k
         JOIN users u ON u.id = k.user_id
         WHERE k.api_key = ? AND u.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > ?)`
      ).bind(apiKey, now),
    ]);
    const ipCheck = checkIp
      ? evaluateIpRestriction(request, orgRes.results[0] as Pick<OrgSettingsRow, 'ip_restriction_enabled' | 'allowed_ips_json'> | undefined)
      : { allowed: true };
    if (!ipCheck.allowed) return { ipCheck, user: null, mfaSetupRequired: false };
    const row = keyRes.results[0] as (AuthUser & { key_id: number }) | undefined;
    if (row) {
      const { key_id: keyId, ...user } = row;
      const minuteAgo = sqlTime(Date.now() - 60_000);
      await env.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)')
        .bind(now, keyId, minuteAgo)
        .run();
      return { ipCheck, user, mfaSetupRequired: false };
    }
    // Invalid `pk_*` key falls through to check a session token if present.
  }

  const rawToken = sessionTokenFrom(request);
  if (!rawToken) {
    if (!checkIp) return { ipCheck: { allowed: true }, user: null, mfaSetupRequired: false };
    return { ipCheck: await checkIpRestriction(request, env), user: null, mfaSetupRequired: false };
  }

  const tokenHash = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    `SELECT o.ip_restriction_enabled, o.allowed_ips_json, o.require_mfa,
            s.auth_method,
            u.id, u.user_id, u.email, u.name, u.role, u.avatar_color, u.avatar_url, u.created_at, u.mfa_enabled_at
     FROM org_settings o
     LEFT JOIN sessions s ON s.token_hash = ? AND s.expires_at > datetime('now')
     LEFT JOIN users u ON u.id = s.user_id AND u.status = 'active'
     WHERE o.id = 1`
  )
    .bind(tokenHash)
    .first<
      Pick<OrgSettingsRow, 'ip_restriction_enabled' | 'allowed_ips_json' | 'require_mfa'> & {
        auth_method: AuthMethod | null;
        mfa_enabled_at: string | null;
      } & Partial<AuthUser>
    >();

  const ipCheck = checkIp ? evaluateIpRestriction(request, row) : { allowed: true };
  if (!ipCheck.allowed || !row?.id) return { ipCheck, user: null, mfaSetupRequired: false };

  const user: AuthUser = {
    id: row.id,
    user_id: row.user_id!,
    email: row.email!,
    name: row.name!,
    role: row.role!,
    avatar_color: row.avatar_color!,
    avatar_url: row.avatar_url!,
    created_at: row.created_at!,
  };
  const mustSetUpMfa = row.auth_method === 'password' && !!row.require_mfa && !row.mfa_enabled_at;
  return { ipCheck, user, mfaSetupRequired: mustSetUpMfa };
}

/**
 * Either a response to return as-is, or the user the request is allowed to act as.
 * Destructure it so that returning `denied` narrows `user` to non-null.
 */
export type AuthGuard = { denied: Response; user: null } | { denied: null; user: AuthUser };

export function requireAuth(user: AuthUser | null): AuthGuard {
  if (!user) return { denied: error('ログインが必要です', 401, 'UNAUTHORIZED'), user: null };
  return { denied: null, user };
}

/** Signed in through a session rather than a personal API key, so a leaked key cannot mint or manage keys. */
export function requireSession(user: AuthUser | null, request: Request): AuthGuard {
  const guard = requireAuth(user);
  if (guard.denied) return guard;
  const keyRefused = refuseApiKey(request);
  return keyRefused ? { denied: keyRefused, user: null } : guard;
}

/** Signed in as a space admin or member. Guests work only in the projects they are added to, so they cannot create one. */
export function requireNonGuest(user: AuthUser | null): AuthGuard {
  if (!user) return { denied: error('ログインが必要です', 401, 'UNAUTHORIZED'), user: null };
  if (user.role === 'guest') return { denied: error('ゲストユーザーはプロジェクトを作成できません。', 403, 'FORBIDDEN'), user: null };
  return { denied: null, user };
}

export function requireAdmin(user: AuthUser | null): AuthGuard {
  if (!user) return { denied: error('ログインが必要です', 401, 'UNAUTHORIZED'), user: null };
  if (user.role !== 'admin') return { denied: error('管理者権限が必要です', 403, 'FORBIDDEN'), user: null };
  return { denied: null, user };
}
