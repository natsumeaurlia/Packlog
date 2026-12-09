import { afterEach, beforeEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createEmailTestHarness, createInboundTestHarness } from 'void/email/testing';
import type { EmailTestHarness } from 'void/email/testing';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import inboundHandler from '../../email/_default.ts';
import issuesPlusHandler from '../../email/issues+[project].ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as emailTestRoute from '../../routes/api/org/email-test.ts';
import * as orgRoute from '../../routes/api/org/index.ts';
import { notifyUsersAndEmail } from '../../server/db.ts';
import { sendNotificationEmail } from '../../server/email.ts';
import type { Env } from '../../server/types.ts';
import { createBackgroundContext, createMemoryDb } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ORIGIN = 'https://tasklog.example.net';

async function seededEnv() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  return { env: { DB } as unknown as Env, sqlite };
}

describe('notification emails', () => {
  let inbox: EmailTestHarness;
  beforeEach(() => {
    inbox = createEmailTestHarness();
  });
  afterEach(() => inbox.dispose());

  it('emails a user mentioned in a comment and reports the provider from the test-mail endpoint', async () => {
    const { env, sqlite } = await seededEnv();
    const admin = sqlite.prepare("SELECT k.api_key FROM api_keys k JOIN users u ON u.id = k.user_id WHERE u.user_id = 'admin'").get() as {
      api_key: string;
    };
    const app = createRouteApp(
      env,
      { '/api/org': orgRoute, '/api/org/email-test': emailTestRoute, '/api/issues/:key/comments': commentsRoute },
      { origin: ORIGIN }
    );
    const asAdmin = { 'X-API-Key': admin.api_key };

    const settings = await app.request('/api/org', {
      method: 'PATCH',
      headers: asAdmin,
      body: { email_restrict_content: false, email_hide_issue_body: false, email_hide_comment_body: false },
    });
    assert.equal(settings.status, 200);

    const comment = await app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: asAdmin,
      body: { content: '@sato メール通知テストコメントです' },
    });
    assert.equal(comment.status, 200);
    const mention = inbox.messages.find((mail) => mail.to[0].email === 'sato@tasklog.example')!;
    assert.equal(mention.subject, '[Tasklog] TASK-1 Cloudflare D1スキーマ設計とマイグレーション整備');
    assert.ok(mention.text!.startsWith('山田 太郎 さんが TASK-1 であなたにメンションしました。'));
    assert.ok(mention.text!.includes('コメント:\n@sato メール通知テストコメントです'));
    assert.ok(mention.text!.endsWith(`課題を開く: ${ORIGIN}/view/TASK-1`));

    const testMail = await app.request('/api/org/email-test', { method: 'POST', headers: asAdmin, body: { to: 'admin@tasklog.example' } });
    assert.equal(testMail.status, 200);
    assert.equal(testMail.data.provider, 'dev-inbox');
    assert.equal(testMail.data.message, 'admin@tasklog.example 宛てのメールを開発サーバーのローカル受信箱に保存しました。');
    const sentTest = inbox.messages.at(-1)!;
    assert.equal(sentTest.to[0].email, 'admin@tasklog.example');
    assert.equal(sentTest.subject, '[Tasklog] テストメール');
    assert.ok(sentTest.text!.includes(`Tasklog を開く: ${ORIGIN}/`));

    const anonymous = await app.request('/api/org/email-test', { method: 'POST', body: { to: 'admin@tasklog.example' } });
    assert.equal(anonymous.status, 401);
  });

  it('hides issue and comment content by default and shows it once the organization allows it', async () => {
    const { env, sqlite } = await seededEnv();
    const ctx = createBackgroundContext();
    const sato = sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number };
    const admin = sqlite.prepare("SELECT id, name FROM users WHERE user_id = 'admin'").get() as { id: number; name: string };
    const notify = () =>
      notifyUsersAndEmail(env, ctx, {
        userIds: [sato.id, admin.id],
        sender: admin,
        origin: ORIGIN,
        issueKey: 'TASK-1',
        summary: 'D1スキーマ設計',
        commentText: '@sato メール通知テストコメントです',
        changes: [{ field: 'status_id', label: '状態', old: '未対応', new: '処理中' }],
        reason: 'comment',
        mentionedIds: [sato.id],
      });

    const restricted = await notify();
    assert.deepEqual(restricted, [{ userId: sato.id, sent: true, provider: 'dev-inbox' }]);
    assert.equal(inbox.messages.length, 1);
    assert.equal(inbox.messages[0].to[0].email, 'sato@tasklog.example');
    assert.equal(inbox.messages[0].from.email, 'noreply@tasklog.localhost');
    assert.equal(inbox.messages[0].subject, '[Tasklog] TASK-1 あなたにメンションしました');
    assert.equal(
      inbox.messages[0].text,
      [
        '山田 太郎 さんが TASK-1 であなたにメンションしました。',
        '（メールセキュリティ設定により、課題の内容は記載していません）',
        `課題を開く: ${ORIGIN}/view/TASK-1`,
      ].join('\n\n')
    );

    sqlite.exec('UPDATE org_settings SET email_restrict_content = 0, email_hide_issue_body = 0, email_hide_comment_body = 0 WHERE id = 1');
    await notify();
    assert.equal(inbox.messages.length, 2);
    assert.equal(inbox.messages[1].subject, '[Tasklog] TASK-1 D1スキーマ設計');
    assert.equal(
      inbox.messages[1].text,
      [
        '山田 太郎 さんが TASK-1 であなたにメンションしました。',
        '件名: D1スキーマ設計',
        '変更内容:\n状態: 未対応 → 処理中',
        'コメント:\n@sato メール通知テストコメントです',
        `課題を開く: ${ORIGIN}/view/TASK-1`,
      ].join('\n\n')
    );

    const notifications = sqlite.prepare("SELECT reason FROM notifications WHERE user_id = ? AND reason = 'mention'").all(sato.id);
    assert.equal(notifications.length, 2);
  });

  it('skips recipients who opted out or whose domain is not allowed, and reports a missing provider', async () => {
    const { env, sqlite } = await seededEnv();
    sqlite.exec('UPDATE org_settings SET email_allowed_domains_json = \'["example.org"]\' WHERE id = 1');
    assert.deepEqual(await sendNotificationEmail(env, env.DB, { toEmail: 'sato@tasklog.example', origin: ORIGIN, issueKey: 'TASK-1' }), {
      skipped: true,
      reason: 'domain_blocked',
      detail: '宛先ドメイン tasklog.example は組織設定の「メールを送信してよい宛先ドメイン」にないため送信しませんでした。',
    });
    sqlite.exec("UPDATE org_settings SET email_allowed_domains_json = '[]' WHERE id = 1");

    sqlite.exec("UPDATE users SET email_notifications = 0 WHERE user_id = 'sato'");
    const sato = sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number };
    assert.deepEqual(await notifyUsersAndEmail(env, null, { userIds: [sato.id], origin: ORIGIN, issueKey: 'TASK-1' }), []);
    assert.equal(inbox.messages.length, 0);

    inbox.dispose();
    const withoutProvider = await sendNotificationEmail(env, env.DB, {
      toEmail: 'sato@tasklog.example',
      origin: ORIGIN,
      issueKey: 'TASK-1',
    });
    assert.ok('skipped' in withoutProvider);
    assert.equal(withoutProvider.reason, 'no_provider_configured');
    assert.ok(withoutProvider.detail.startsWith('メール送信が設定されていません。void.config.ts に email: { from: '));
  });
});

describe('inbound email', () => {
  it('creates an issue from mail sent to <PROJECT_KEY>@domain, decoding an RFC 2047 subject', async () => {
    const { env, sqlite } = await seededEnv();
    const harness = createInboundTestHarness({ routes: { _default: inboundHandler }, env, slug: null });
    const subject = `=?UTF-8?B?${Buffer.from('メールからの新規問い合わせ', 'utf-8').toString('base64')}?=`;

    const result = await harness.deliver({
      from: 'sato@tasklog.example',
      to: 'TASK@tasklog.example.com',
      subject,
      text: 'Please check the login screen.',
    });
    assert.equal(result.handler, '_default');

    const issue = sqlite.prepare("SELECT * FROM issues WHERE issue_key = 'TASK-9'").get() as Record<string, unknown>;
    assert.equal(issue.summary, 'メールからの新規問い合わせ');
    assert.equal(issue.priority_id, 3);
    assert.equal(issue.description, '送信元: sato@tasklog.example\n\nPlease check the login screen.');
    const sato = sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number };
    assert.equal(issue.created_by, sato.id);
    const pack = sqlite.prepare("SELECT issue_seq FROM projects WHERE project_key = 'TASK'").get() as { issue_seq: number };
    assert.equal(pack.issue_seq, 9);
    const activity = sqlite.prepare('SELECT type, content_json FROM activities WHERE issue_id = ?').get(issue.id as number) as {
      type: number;
      content_json: string;
    };
    assert.equal(activity.type, 1);
    assert.equal(JSON.parse(activity.content_json).issue_key, 'TASK-9');

    await harness.deliver({ from: 'sato@tasklog.example', to: 'issues+web@tasklog.example.com', subject: 'Plus addressing', text: 'body' });
    const web = sqlite.prepare("SELECT summary, created_by FROM issues WHERE issue_key = 'WEB-4'").get() as Record<string, unknown>;
    assert.equal(web.summary, 'Plus addressing');
    assert.equal(web.created_by, sato.id);
    assert.deepEqual(harness.rejects, []);
  });

  it('turns away a stranger, a user outside the project and a deactivated user, and changes nothing', async () => {
    const { env, sqlite } = await seededEnv();
    const harness = createInboundTestHarness({ routes: { _default: inboundHandler }, env, slug: null });
    const count = (table: string) => (sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    const before = [count('issues'), count('issue_comments'), count('activities')];
    const refusal = 'Tasklog takes mail for a project only from the registered address of one of its members.';

    await harness.deliver({ from: 'someone@else.example', to: 'TASK@tasklog.example.com', subject: 'New issue', text: 'x' });
    await harness.deliver({ from: 'someone@else.example', to: 'TASK@tasklog.example.com', subject: 'Re: [TASK-1]', text: 'x' });
    await harness.deliver({ from: 'suzuki@tasklog.example', to: 'WEB@tasklog.example.com', subject: 'Not my project', text: 'x' });
    sqlite.exec("UPDATE users SET status = 'pending' WHERE user_id = 'tanaka'");
    await harness.deliver({ from: 'tanaka@tasklog.example', to: 'TASK@tasklog.example.com', subject: 'Deactivated', text: 'x' });
    await harness.deliver({ from: 'sato@tasklog.example', to: 'nope@tasklog.example.com', subject: 'Hello', text: 'x' });

    assert.deepEqual(harness.rejects, [refusal, refusal, refusal, refusal, refusal]);
    assert.deepEqual([count('issues'), count('issue_comments'), count('activities')], before);
  });

  it('comments only on an issue of the addressed project, and lets a space admin write to any project', async () => {
    const { env, sqlite } = await seededEnv();
    const harness = createInboundTestHarness({ routes: { _default: inboundHandler }, env, slug: null });
    const commentsOn = (key: string) =>
      (
        sqlite
          .prepare('SELECT COUNT(*) AS c FROM issue_comments WHERE issue_id = (SELECT id FROM issues WHERE issue_key = ?)')
          .get(key) as {
          c: number;
        }
      ).c;
    const packBefore = commentsOn('TASK-1');
    const webBefore = commentsOn('WEB-1');

    await harness.deliver({
      from: 'sato@tasklog.example',
      to: 'WEB@tasklog.example.com',
      subject: 'Re: [TASK-1] wrong address',
      text: 'x',
    });
    assert.equal(commentsOn('TASK-1'), packBefore);
    const filed = sqlite.prepare("SELECT summary FROM issues WHERE issue_key = 'WEB-4'").get() as { summary: string };
    assert.equal(filed.summary, 'Re: [TASK-1] wrong address');

    sqlite.exec("DELETE FROM project_members WHERE user_id = (SELECT id FROM users WHERE user_id = 'admin')");
    await harness.deliver({
      from: 'admin@tasklog.example',
      to: 'WEB@tasklog.example.com',
      subject: 'Re: [WEB-1] from the admin',
      text: 'x',
    });
    assert.equal(commentsOn('WEB-1'), webBefore + 1);
    assert.deepEqual(harness.rejects, []);
  });

  it('stores a Japanese body and the text part of a multipart message as readable text', async () => {
    const { env, sqlite } = await seededEnv();
    const harness = createInboundTestHarness({ routes: { _default: inboundHandler }, env, slug: null });
    const description = () =>
      (sqlite.prepare('SELECT description FROM issues ORDER BY id DESC LIMIT 1').get() as { description: string }).description;

    await harness.deliver({
      from: 'sato@tasklog.example',
      to: 'TASK@tasklog.example.com',
      subject: 'ログインできない',
      text: 'ログイン画面が表示されません。\n確認をお願いします。',
    });
    assert.equal(description(), '送信元: sato@tasklog.example\n\nログイン画面が表示されません。\n確認をお願いします。');

    await harness.deliver({
      from: 'sato@tasklog.example',
      to: 'TASK@tasklog.example.com',
      subject: 'HTML メール',
      text: 'テキスト本文です',
      html: '<p>HTML本文です</p>',
    });
    assert.equal(description(), '送信元: sato@tasklog.example\n\nテキスト本文です');

    await harness.deliver({
      from: 'sato@tasklog.example',
      to: 'TASK@tasklog.example.com',
      subject: 'HTML だけ',
      html: '<p>一行目</p><p>二行目 &amp; 三</p>',
    });
    assert.equal(description(), '送信元: sato@tasklog.example\n\n一行目\n二行目 & 三');

    await harness.deliver({
      from: 'sato@tasklog.example',
      to: 'TASK@tasklog.example.com',
      subject: '分割タグ',
      html: '<scr<br>ipt><div>二行目<br/>三行目</div> a <> b',
    });
    assert.equal(description(), '送信元: sato@tasklog.example\n\nipt>二行目\n三行目\n a <> b');
  });

  it('reads the visible body of an HTML document, whatever markup comes before it', async () => {
    const { env, sqlite } = await seededEnv();
    const harness = createInboundTestHarness({ routes: { _default: inboundHandler }, env, slug: null });
    const documents = [
      '<!doctype html><html><head><title>件名</title><style>p { color: red }</style></head><body><p>見える本文</p></body></html>',
      // No </head> and no <body>.
      '<!doctype html><html><head><title>件名</title><p>見える本文</p></html>',
      `<!--${'x'.repeat(300_000)}--><p>見える本文</p>`,
      `<img src="data:image/png;base64,${'A'.repeat(300_000)}"><p>見える本文</p>`,
    ];
    for (const html of documents) {
      await harness.deliver({ from: 'sato@tasklog.example', to: 'TASK@tasklog.example.com', subject: 'HTML 文書', html });
      const { description } = sqlite.prepare('SELECT description FROM issues ORDER BY id DESC LIMIT 1').get() as { description: string };
      assert.equal(description, '送信元: sato@tasklog.example\n\n見える本文', html.slice(0, 60));
    }
  });

  it('takes issues+<PROJECT_KEY>@ on its own handler, the address a mail subdomain receives', async () => {
    const { env, sqlite } = await seededEnv();
    const harness = createInboundTestHarness({
      routes: { 'issues+[project]': issuesPlusHandler, _default: inboundHandler },
      env,
      slug: null,
    });
    const result = await harness.deliver({
      from: 'sato@tasklog.example',
      to: 'issues+task@mail.tasklog.example.com',
      subject: '件名',
      text: '本文',
    });
    assert.equal(result.handler, 'issues+[project]');
    assert.deepEqual(result.params, { project: 'task' });
    const issue = sqlite.prepare("SELECT summary, description FROM issues WHERE issue_key = 'TASK-9'").get() as Record<string, unknown>;
    assert.deepEqual({ ...issue }, { summary: '件名', description: '送信元: sato@tasklog.example\n\n本文' });

    const platform = createInboundTestHarness({
      routes: { 'issues+[project]': issuesPlusHandler, _default: inboundHandler },
      env,
      slug: 'tasklog',
    });
    const relayed = await platform.deliver({
      from: 'sato@tasklog.example',
      to: 'tasklog+issues+web@mail.void.example',
      subject: '共有ドメイン経由',
      text: '本文',
    });
    assert.equal(relayed.handler, 'issues+[project]');
    const web = sqlite.prepare("SELECT summary FROM issues WHERE issue_key = 'WEB-4'").get() as { summary: string };
    assert.equal(web.summary, '共有ドメイン経由');
  });

  it('appends a comment when the subject references an existing issue key', async () => {
    const { env, sqlite } = await seededEnv();
    const harness = createInboundTestHarness({ routes: { _default: inboundHandler }, env, slug: null });
    const comments = () =>
      (
        sqlite
          .prepare("SELECT COUNT(*) AS c FROM issue_comments WHERE issue_id = (SELECT id FROM issues WHERE issue_key = 'TASK-1')")
          .get() as { c: number }
      ).c;
    const issuesBefore = (sqlite.prepare('SELECT COUNT(*) AS c FROM issues').get() as { c: number }).c;
    const before = comments();

    await harness.deliver({
      from: 'Sato@Tasklog.example',
      to: 'TASK@tasklog.example.com',
      subject: 'Re: [TASK-1] progress',
      text: 'メールへの返信でコメントします。',
    });

    assert.equal(comments(), before + 1);
    const comment = sqlite.prepare('SELECT content FROM issue_comments ORDER BY id DESC LIMIT 1').get() as { content: string };
    assert.equal(comment.content, 'メール返信 (sato@tasklog.example):\n\nメールへの返信でコメントします。');
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS c FROM issues').get() as { c: number }).c, issuesBefore);
  });
});
