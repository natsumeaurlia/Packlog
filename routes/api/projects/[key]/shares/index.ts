import { defineHandler } from 'void';
import { hashPassword, randomHex, sha256Hex } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import { parseBoolFlag, requireProjectAdmin } from '#server/projects.ts';
import type { RequestBody } from '#server/types.ts';

export const GET = defineHandler(async (c) => {
  const { denied, project } = await requireProjectAdmin(c);
  if (denied) return denied;
  const { results } = await c.env.DB.prepare(
    `SELECT l.id, l.can_edit, l.password_hash IS NOT NULL AS has_password, u.name AS created_by_name, l.created_at
       FROM project_share_links l LEFT JOIN users u ON u.id = l.created_by
      WHERE l.project_id = ? ORDER BY l.id DESC`
  )
    .bind(project.id)
    .all<{ id: number; can_edit: number; has_password: number; created_by_name: string | null; created_at: string }>();
  return json({ links: results.map((r) => ({ ...r, can_edit: r.can_edit === 1, has_password: r.has_password === 1 })) });
});

export const POST = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { denied, project, user } = await requireProjectAdmin(c);
  if (denied) return denied;
  // A body that is not a JSON object would lose the password it was sent with.
  const body = await request.json<RequestBody | null>().catch(() => null);
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return error('JSONオブジェクトを送ってください', 400, 'INVALID_INPUT');
  const { password } = body;
  if (password !== undefined && (typeof password !== 'string' || password.length < 8 || password.length > 128)) {
    return error('パスワードは8〜128文字で入力してください', 400, 'INVALID_INPUT');
  }
  const canEdit = parseBoolFlag(body.can_edit);
  const passwordHash = password === undefined ? null : await hashPassword(password);
  const token = randomHex(24);
  const tokenHash = await sha256Hex(token);
  const handle = `share-link-${tokenHash.slice(0, 16)}`;
  // Suspended and omitted from project_members so nobody can sign in as it, assign it, or notify it.
  const [, created] = await env.DB.batch<{ id: number; created_at: string }>([
    env.DB.prepare(
      `INSERT INTO users (user_id, email, name, password_hash, role, status, email_notifications, is_share_link)
       VALUES (?, ?, '共有リンク', '', 'guest', 'suspended', 0, 1)`
    ).bind(handle, `${handle}@share-link.invalid`),
    env.DB.prepare(
      `INSERT INTO project_share_links (project_id, token_hash, password_hash, can_edit, actor_id, created_by)
       VALUES (?, ?, ?, ?, (SELECT id FROM users WHERE user_id = ?), ?) RETURNING id, created_at`
    ).bind(project.id, tokenHash, passwordHash, canEdit ? 1 : 0, handle, user.id),
    env.DB.prepare(
      `UPDATE users SET name = '共有リンク #' || (SELECT id FROM project_share_links WHERE token_hash = ?) WHERE user_id = ?`
    ).bind(tokenHash, handle),
  ]);
  const { id, created_at } = created.results[0];
  const link = { id, can_edit: canEdit, has_password: passwordHash !== null, created_by_name: user.name, created_at };
  const sharePath = `#/share/project/${token}`;
  return json({ link, token, share_path: sharePath, share_url: `${url.origin}/${sharePath}` }, 201);
});
