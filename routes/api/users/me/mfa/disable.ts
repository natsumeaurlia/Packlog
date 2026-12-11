import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { accountPolicy, requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { clearMfa, loadMfaAccount, mfaState, sessionOnlyError } from '#server/mfa.ts';
import { recheckPassword } from '#server/password-recheck.ts';

/** Turns two-step verification off after re-checking the password. Refused while the organization requires it. */
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const notSession = await sessionOnlyError(request, env.DB, user.id);
  if (notSession) return notSession;
  const body = await parseBody(request);
  const account = await loadMfaAccount(env.DB, user.id);
  if (!account) return error('ユーザーが見つかりません', 404, 'NOT_FOUND');
  const wasOn = mfaState(account) === 'on';
  if (wasOn && (await accountPolicy(env.DB)).requireMfa) {
    return error('組織の設定で2段階認証が必須のため、無効にできません。', 403, 'MFA_REQUIRED_BY_ORG');
  }
  const wrong = await recheckPassword(env.DB, request, user, String(body.password ?? ''), account.password_hash, {
    purpose: '2段階認証の無効化',
    message: 'パスワードが正しくありません',
  });
  if (wrong) return wrong;
  await clearMfa(env.DB, user.id);
  if (wasOn) {
    await recordAuditLog(env.DB, { user, action: '2段階認証を無効化', category: 'security', target: user.email, request });
  }
  return json({ enabled: false });
});
