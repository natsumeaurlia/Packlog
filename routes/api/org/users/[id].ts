import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { sendSignupApprovedEmail } from '#server/account-email.ts';
import { recordAuditLog } from '#server/audit.ts';
import { requireAdmin } from '#server/auth.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { describeMailResult } from '#server/email.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import type { AuthUser, UserRow } from '#server/types.ts';
import { IS_PERSON, deleteUserRow } from '#server/users.ts';

type TargetGuard = { denied: Response; user: null; targetId: null } | { denied: null; user: AuthUser; targetId: number };

/** What both handlers check first: `:id` is a number, the caller is an admin, and the target is not a share link's row. */
async function requireAdminAndTarget(c: CloudContext): Promise<TargetGuard> {
  const id = digitsParam(c, 'id');
  if (id === null) return { denied: apiNotFound(c), user: null, targetId: null };
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return { denied, user: null, targetId: null };
  const link = await apiContext(c).env.DB.prepare(`SELECT 1 FROM users WHERE id = ? AND NOT ${IS_PERSON}`).bind(Number(id)).first();
  if (link) return { denied: error('ユーザーが見つかりません', 404, 'NOT_FOUND'), user: null, targetId: null };
  return { denied: null, user, targetId: Number(id) };
}

/**
 * Updates a user's role, approves a pending signup, or reactivates a suspended account, from the Organization Users tab.
 * An approval mails the user that they can sign in; `mail` says whether it went out.
 */
export const PATCH = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { denied, user, targetId } = await requireAdminAndTarget(c);
  if (denied) return denied;
  const body = await parseBody(request);
  let mail: ReturnType<typeof describeMailResult> | undefined;
  if (body.status === 'active') {
    const res = await env.DB.prepare("UPDATE users SET status = 'active', updated_at = ? WHERE id = ? AND status = 'pending'")
      .bind(nowSql(), targetId)
      .run();
    if (res.meta.changes) {
      await recordAuditLog(env.DB, { user, action: 'ユーザー登録を承認', category: 'user', target: `user#${targetId}`, request });
      const approved = (await env.DB.prepare('SELECT name, email FROM users WHERE id = ?')
        .bind(targetId)
        .first<Pick<UserRow, 'name' | 'email'>>())!;
      mail = describeMailResult(await sendSignupApprovedEmail(env, { origin: url.origin, user: approved }), approved.email);
    } else {
      const resumed = await env.DB.prepare("UPDATE users SET status = 'active', updated_at = ? WHERE id = ? AND status = 'suspended'")
        .bind(nowSql(), targetId)
        .run();
      if (resumed.meta.changes) {
        await recordAuditLog(env.DB, { user, action: 'ユーザーの停止を解除', category: 'user', target: `user#${targetId}`, request });
      }
    }
  }
  if (body.role && ['admin', 'member', 'guest'].includes(body.role)) {
    await env.DB.prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?').bind(body.role, nowSql(), targetId).run();
    if (body.role === 'guest') {
      // A guest is at most a project member. Left stored, the administrator role would come back if the user is made a member again.
      await env.DB.prepare("UPDATE project_members SET role = 'member' WHERE user_id = ? AND role = 'admin'").bind(targetId).run();
    }
    await recordAuditLog(env.DB, {
      user,
      action: 'ユーザー権限を変更',
      category: 'user',
      target: `user#${targetId} -> ${body.role}`,
      request,
    });
  }
  const updated = await env.DB.prepare('SELECT id, user_id, email, name, role, avatar_color, created_at FROM users WHERE id = ?')
    .bind(targetId)
    .first<Pick<UserRow, 'id' | 'user_id' | 'email' | 'name' | 'role' | 'avatar_color' | 'created_at'>>();
  return json({ user: updated, mail });
});

export const DELETE = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user, targetId } = await requireAdminAndTarget(c);
  if (denied) return denied;
  if (targetId === user.id) return error('自分自身は削除できません', 400);
  const target = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(targetId).first<Pick<UserRow, 'email'>>();
  if (!target) return error('ユーザーが見つかりません', 404, 'NOT_FOUND');
  await deleteUserRow(env.DB, targetId);
  await recordAuditLog(env.DB, { user, action: 'ユーザーを削除', category: 'user', target: target.email, request });
  return json({ ok: true });
});
