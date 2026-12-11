import { defineHandler } from 'void';
import { error, json } from '#server/http.ts';
import { requireProjectAdmin, withProjectBody } from '#server/projects.ts';
import type { TeamRow, UserRow } from '#server/types.ts';

/**
 * Adds one user to the project with `{ user_id, role? }`, or with `{ team_id }` every active member a team has
 * right now, as project members. A team is not linked: people who join the team later are not added.
 */
export const POST = defineHandler(async (c) =>
  withProjectBody(c, await requireProjectAdmin(c, 'NOT_FOUND'), async ({ env, project, user, body }) => {
    if (body.team_id !== undefined) {
      const team = await env.DB.prepare('SELECT id, name FROM teams WHERE id = ?')
        .bind(Number(body.team_id))
        .first<Pick<TeamRow, 'id' | 'name'>>();
      if (!team) return error('チームが見つかりません', 404, 'NOT_FOUND');
      const res = await env.DB.prepare(
        `INSERT OR IGNORE INTO project_members (project_id, user_id, role)
           SELECT ?, tm.user_id, 'member' FROM team_members tm JOIN users u ON u.id = tm.user_id
            WHERE tm.team_id = ? AND u.status = 'active'`
      )
        .bind(project.id, team.id)
        .run();
      return json({ ok: true, added: res.meta.changes, team: team.name }, 201);
    }

    const targetUserId = Number(body.user_id);
    if (!targetUserId) return error('ユーザーを指定してください', 400);
    // A project has administrators and members; a space guest joins a project as a member.
    const role = body.role === undefined ? 'member' : body.role;
    if (role !== 'admin' && role !== 'member') return error('権限は「メンバー」か「プロジェクト管理者」を指定してください', 400);
    // Only space admins can see accounts that are not active, so anyone else gets the 404 of an unknown id.
    const activeOnly = user.role === 'admin' ? '' : "AND status = 'active'";
    // One statement checks the guest rule and writes, so a user who is made a guest at the same moment is never stored as an administrator.
    const res = await env.DB.prepare(
      `INSERT INTO project_members (project_id, user_id, role)
         SELECT ?, id, ? FROM users WHERE id = ? AND (role != 'guest' OR ? = 'member') ${activeOnly}
         ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`
    )
      .bind(project.id, role, targetUserId, role)
      .run();
    if (!res.meta.changes) {
      const target = await env.DB.prepare(`SELECT id FROM users WHERE id = ? ${activeOnly}`)
        .bind(targetUserId)
        .first<Pick<UserRow, 'id'>>();
      return target ? error('ゲストはプロジェクト管理者にできません', 400) : error('ユーザーが見つかりません', 404, 'NOT_FOUND');
    }
    return json({ ok: true }, 201);
  })
);
