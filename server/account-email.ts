import { sqlTime } from './auth.ts';
import { sanitizeDisplayName, sendMail } from './email.ts';
import type { EmailSendResult } from './email.ts';
import type { Env, SpaceSettingsRow, UserRow } from './types.ts';

type MailEnv = Parameters<typeof sendMail>[0] & Pick<Env, 'DB'>;
type Person = Pick<UserRow, 'name' | 'email'>;

const singleLine = (value: string): string => value.replace(/[\r\n\0]+/g, ' ').trim();
const PENDING_NOTIFY_WINDOW_MS = 5 * 60 * 1000;

async function spaceName(db: D1Database): Promise<string> {
  const row = await db.prepare('SELECT space_name FROM space_settings WHERE id = 1').first<Pick<SpaceSettingsRow, 'space_name'>>();
  return row?.space_name || 'Tasklog';
}

/** Mails an invite-pending user the link that lets them set a password and join. */
export async function sendInviteEmail(
  env: MailEnv,
  { origin, invitee, inviter, token }: { origin: string; invitee: Person; inviter: Pick<UserRow, 'name'>; token: string }
): Promise<EmailSendResult> {
  const space = await spaceName(env.DB);
  return sendMail(env, env.DB, {
    toEmail: invitee.email,
    subject: `[Tasklog] ${space} への招待`,
    text: [
      `${invitee.name} さん`,
      `${inviter.name} さんが Tasklog「${space}」にあなたを招待しました。`,
      `次のリンクを開いてパスワードを決めると、${invitee.email} でログインできるようになります。\n${origin}/invite?token=${token}`,
      'このリンクの有効期限は7日間です。リンクが再発行されると、このリンクは使えなくなります。',
    ].join('\n\n'),
  });
}

/** Tells someone an admin added that their account exists and where to sign in. The password stays out of mail. */
export async function sendAccountCreatedEmail(
  env: MailEnv,
  { origin, user, creator }: { origin: string; user: Person; creator: Pick<UserRow, 'name'> }
): Promise<EmailSendResult> {
  const space = await spaceName(env.DB);
  return sendMail(env, env.DB, {
    toEmail: user.email,
    subject: `[Tasklog] ${space} のアカウントが作成されました`,
    text: [
      `${user.name} さん`,
      `${creator.name} さんが Tasklog「${space}」にあなたのアカウントを作成しました。`,
      `ログインページ: ${origin}/\nメールアドレス: ${user.email}`,
      '初期パスワードはこのメールには記載していません。アカウントを作成した管理者から受け取ってください。',
    ].join('\n\n'),
  });
}

/** Tells a self-registered user that an admin approved the signup, so they can sign in now. */
export async function sendSignupApprovedEmail(env: MailEnv, { origin, user }: { origin: string; user: Person }): Promise<EmailSendResult> {
  const space = await spaceName(env.DB);
  return sendMail(env, env.DB, {
    toEmail: user.email,
    subject: `[Tasklog] ${space} への登録が承認されました`,
    text: [
      `${user.name} さん`,
      `Tasklog「${space}」への登録が承認されました。登録したメールアドレスとパスワードでログインできます。`,
      `ログインページ: ${origin}/`,
    ].join('\n\n'),
  });
}

/**
 * Tells every active admin who takes email notifications that a signup waits for approval.
 * For `routes/api/auth/register.ts` to call once it has stored a pending account.
 */
export async function notifyAdminsOfPendingSignup(
  env: MailEnv,
  origin: string,
  user: Pick<UserRow, 'name' | 'email' | 'user_id'>
): Promise<EmailSendResult[]> {
  const recentPending = await env.DB.prepare(
    "SELECT 1 FROM users WHERE status = 'pending' AND LOWER(email) != LOWER(?) AND created_at > ? LIMIT 1"
  )
    .bind(user.email, sqlTime(Date.now() - PENDING_NOTIFY_WINDOW_MS))
    .first();
  if (recentPending) return [];

  const { results: admins } = await env.DB.prepare(
    "SELECT email FROM users WHERE role = 'admin' AND status = 'active' AND email_notifications = 1 ORDER BY id"
  ).all<Pick<UserRow, 'email'>>();
  const space = await spaceName(env.DB);
  const safeName = sanitizeDisplayName(user.name);
  const results: EmailSendResult[] = [];
  for (const admin of admins) {
    results.push(
      await sendMail(env, env.DB, {
        toEmail: admin.email,
        subject: `[Tasklog] ${singleLine(space)} への登録承認待ちがあります`,
        text: [
          `${safeName} さん (@${user.user_id}, ${user.email}) が Tasklog「${space}」に新規登録しました。`,
          '承認するまで、このユーザーはログインできません。',
          `承認または拒否: ${origin}/org?section=users`,
        ].join('\n\n'),
      })
    );
  }
  return results;
}
