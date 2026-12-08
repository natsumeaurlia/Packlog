import { beforeAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as commentItemRoute from '../../routes/api/issues/[key]/comments/[id].ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as docItemRoute from '../../routes/api/projects/[key]/documents/[id].ts';
import * as docsRoute from '../../routes/api/projects/[key]/documents/index.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as membersRoute from '../../routes/api/projects/[key]/members/index.ts';
import * as wikiItemRoute from '../../routes/api/projects/[key]/wikis/[...wiki].ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as keywordSearchRoute from '../../routes/api/search.ts';
import * as issueSearchRoute from '../../routes/api/search/issues.ts';
import * as quickSearchRoute from '../../routes/api/search/quick.ts';
import * as usersRoute from '../../routes/api/users/index.ts';
import { ensureSearchIndexBackfilled, reindexIssue } from '../../server/jp-search.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp, type RouteApp, type RouteResponse } from '../helpers/route-app.ts';

const PASSWORD = ['fts', 'search', '123'].join('-');

function buildApp(db: ReturnType<typeof createMemoryDb>): RouteApp {
  const storage = { put: async () => null, delete: async () => null };
  return createRouteApp({ DB: db.DB, STORAGE: storage } as unknown as Env, {
    '/api/auth/register': registerRoute,
    '/api/users': usersRoute,
    '/api/projects': projectsRoute,
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/members': membersRoute,
    '/api/projects/:key/issues': issuesRoute,
    '/api/projects/:key/wikis': wikisRoute,
    '/api/projects/:key/wikis/:wiki{.+}': wikiItemRoute,
    '/api/projects/:key/documents': docsRoute,
    '/api/projects/:key/documents/:id': docItemRoute,
    '/api/issues/:key': issueRoute,
    '/api/issues/:key/comments': commentsRoute,
    '/api/issues/:key/comments/:id': commentItemRoute,
    '/api/search': keywordSearchRoute,
    '/api/search/issues': issueSearchRoute,
    '/api/search/quick': quickSearchRoute,
  });
}

describe('FTS5 Japanese search API and index lifecycle', () => {
  let app: RouteApp;
  let sqlite: ReturnType<typeof createMemoryDb>['sqlite'];
  const keyOf: Record<string, string> = {};
  const ids: Record<string, number> = {};

  async function call(who: string, path: string, options: { method?: string; body?: unknown } = {}): Promise<RouteResponse> {
    return app.request(path, { ...options, headers: { 'X-API-Key': keyOf[who] } });
  }

  beforeAll(async () => {
    const db = createMemoryDb();
    sqlite = db.sqlite;
    app = buildApp(db);

    const admin = await app.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'admin@fts.test', name: '管理者', password: PASSWORD, user_id: 'admin' },
    });
    assert.equal(admin.status, 201);
    ids.admin = admin.data.user.id;
    keyOf.admin = issueApiKey(sqlite, ids.admin);

    for (const [userId, name, role] of [
      ['suzuki', '鈴木', 'member'],
      ['guest1', '外部ゲスト', 'guest'],
    ] as const) {
      const user = await call('admin', '/api/users', {
        method: 'POST',
        body: { email: `${userId}@fts.test`, name, password: PASSWORD, user_id: userId, role },
      });
      assert.equal(user.status, 201);
      ids[userId] = user.data.user.id;
      keyOf[userId] = issueApiKey(sqlite, ids[userId]);
    }

    for (const [project_key, name, members] of [
      ['ALPHA', 'アルファ基盤', ['suzuki', 'guest1']],
      ['SECRET', 'シークレット案件', []],
      ['ARC', 'アーカイブ済み', ['suzuki']],
    ] as const) {
      const proj = await call('admin', '/api/projects', { method: 'POST', body: { project_key, name } });
      assert.equal(proj.status, 201);
      ids[project_key] = proj.data.project.id;
      for (const m of members) {
        await call('admin', `/api/projects/${project_key}/members`, { method: 'POST', body: { user_id: ids[m] } });
      }
    }

    // ALPHA content across issue, wiki, document
    const i1 = await call('admin', '/api/projects/ALPHA/issues', {
      method: 'POST',
      body: { summary: '通知設定のログインバグ', description: '消費税の請求データ出力を修正する' },
    });
    assert.equal(i1.status, 201);
    ids.alpha1 = i1.data.issue.id;

    const i2 = await call('admin', '/api/projects/ALPHA/issues', {
      method: 'POST',
      body: { summary: 'API権限レビュー', description: '一般メモ: 通知フローの補足を確認' },
    });
    assert.equal(i2.status, 201);
    ids.alpha2 = i2.data.issue.id;

    const w1 = await call('admin', '/api/projects/ALPHA/wikis', {
      method: 'POST',
      body: { name: '権限マトリクス', content: 'サーバーとキャッシュの運用手順' },
    });
    assert.equal(w1.status, 201);
    ids.alphaWiki = w1.data.wiki.id;

    const d1 = await call('admin', '/api/projects/ALPHA/documents', {
      method: 'POST',
      body: { title: '検索アーキテクチャ設計書', content: '全文検索インデックスとビグラム設計' },
    });
    assert.equal(d1.status, 201);
    ids.alphaDoc = d1.data.document.id;

    // SECRET project content (must never leak to suzuki or guest1)
    assert.equal(
      (
        await call('admin', '/api/projects/SECRET/issues', {
          method: 'POST',
          body: { summary: '極秘の通知トークン管理', description: '社外秘の請求情報' },
        })
      ).status,
      201
    );
    assert.equal(
      (
        await call('admin', '/api/projects/SECRET/wikis', {
          method: 'POST',
          body: { name: '極秘権限ガイド', content: '極秘サーバー構成' },
        })
      ).status,
      201
    );
    assert.equal(
      (
        await call('admin', '/api/projects/SECRET/documents', {
          method: 'POST',
          body: { title: '極秘検索仕様書', content: '極秘ドキュメント内容' },
        })
      ).status,
      201
    );

    // ARC archived project content (must not appear in search)
    assert.equal(
      (
        await call('admin', '/api/projects/ARC/issues', {
          method: 'POST',
          body: { summary: '過去の通知タスク' },
        })
      ).status,
      201
    );
    assert.equal((await call('admin', '/api/projects/ARC', { method: 'PATCH', body: { archived: true } })).status, 200);
  });

  it('requires authentication on /api/search/quick and returns empty results for blank queries', async () => {
    const anon = await app.request('/api/search/quick?q=通知');
    assert.equal(anon.status, 401);

    const blank = await call('admin', '/api/search/quick?q=%20%20');
    assert.equal(blank.status, 200);
    assert.deepEqual(blank.data, { issues: [], wikis: [], documents: [], projects: [] });
  });

  it('finds 2-char Japanese, 1-char fallback, and katakana/hiragana/NFKC variants across issues, wikis, documents, and projects', async () => {
    // 2-char Japanese ("通知") ranks title match (ALPHA-1) ahead of body-only match (ALPHA-2)
    const notify = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('通知')}`);
    assert.equal(notify.status, 200);
    assert.deepEqual(
      notify.data.issues.map((i: { issue_key: string }) => i.issue_key),
      ['ALPHA-1', 'ALPHA-2']
    );

    // 2-char Japanese across wiki + issue ("権限")
    const perm = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('権限')}`);
    assert.equal(perm.status, 200);
    assert.deepEqual(
      perm.data.issues.map((i: { issue_key: string }) => i.issue_key),
      ['ALPHA-2']
    );
    assert.deepEqual(
      perm.data.wikis.map((w: { name: string }) => w.name),
      ['権限マトリクス']
    );

    // 2-char Japanese in documents ("検索", "設計")
    const docHit = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('検索')}`);
    assert.equal(docHit.status, 200);
    assert.deepEqual(
      docHit.data.documents.map((d: { title: string }) => d.title),
      ['検索アーキテクチャ設計書']
    );

    // Katakana <-> hiragana <-> half-width katakana <-> full-width ASCII equivalence
    const hiraLogin = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('ろぐいん')}`);
    assert.deepEqual(
      hiraLogin.data.issues.map((i: { issue_key: string }) => i.issue_key),
      ['ALPHA-1']
    );

    const halfKataServer = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('ｻｰﾊﾞｰ')}`);
    assert.deepEqual(
      halfKataServer.data.wikis.map((w: { name: string }) => w.name),
      ['権限マトリクス']
    );

    const fullWidthApi = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('ＡＰＩ')}`);
    assert.deepEqual(
      fullWidthApi.data.issues.map((i: { issue_key: string }) => i.issue_key),
      ['ALPHA-2']
    );

    // Single-char Japanese trailing kanji ("税" from "消費税")
    const singleChar = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('税')}`);
    assert.deepEqual(
      singleChar.data.issues.map((i: { issue_key: string }) => i.issue_key),
      ['ALPHA-1']
    );

    // Project name matching in hiragana against katakana project name ("あるふぁ" -> "アルファ基盤")
    const projHit = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('あるふぁ')}`);
    assert.deepEqual(
      projHit.data.projects.map((p: { project_key: string }) => p.project_key),
      ['ALPHA']
    );

    // Project-scoped issue list supports both `q` and `keyword` with Japanese normalization
    const projIssuesQ = await call('suzuki', `/api/projects/ALPHA/issues?q=${encodeURIComponent('ろぐいん')}`);
    assert.equal(projIssuesQ.status, 200);
    assert.deepEqual(
      projIssuesQ.data.issues.map((i: { issue_key: string }) => i.issue_key),
      ['ALPHA-1']
    );
  });

  it('strictly isolates non-member projects, archived projects, and internal items for guests', async () => {
    // Admin sees SECRET matches
    const adminSecret = await call('admin', `/api/search/quick?q=${encodeURIComponent('極秘')}`);
    assert.equal(adminSecret.status, 200);
    assert.equal(adminSecret.data.issues.length, 1);
    assert.equal(adminSecret.data.wikis.length, 1);
    assert.equal(adminSecret.data.documents.length, 1);

    // Member suzuki NEVER sees SECRET issues, wikis, documents, or projects
    const suzukiSecret = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('極秘')}`);
    assert.deepEqual(suzukiSecret.data, { issues: [], wikis: [], documents: [], projects: [] });

    const suzukiSecretProj = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('しーくれっと')}`);
    assert.deepEqual(suzukiSecretProj.data.projects, []);

    // Archived project ARC never appears even for admin or member
    const archivedCheck = await call('admin', `/api/search/quick?q=${encodeURIComponent('過去の通知')}`);
    assert.deepEqual(archivedCheck.data.issues, []);

    // Guest cannot see index entries flagged is_internal = 1
    sqlite.prepare("UPDATE search_index_meta SET is_internal = 1 WHERE entity_type = 'wiki' AND entity_id = ?").run(ids.alphaWiki);
    try {
      const guestRes = await call('guest1', `/api/search/quick?q=${encodeURIComponent('権限')}`);
      assert.deepEqual(guestRes.data.wikis, []);
      const memberRes = await call('suzuki', `/api/search/quick?q=${encodeURIComponent('権限')}`);
      assert.equal(memberRes.data.wikis.length, 1);
    } finally {
      sqlite.prepare("UPDATE search_index_meta SET is_internal = 0 WHERE entity_type = 'wiki' AND entity_id = ?").run(ids.alphaWiki);
    }
  });

  it('handles FTS5 special-character queries safely via HTTP without errors', async () => {
    for (const q of ['"', '*', 'OR', 'NEAR', '(通知 OR 権限)', 'title_tokens:abc', '-通知', '%']) {
      const res = await call('suzuki', `/api/search/quick?q=${encodeURIComponent(q)}`);
      assert.equal(res.status, 200, `Unexpected status for q=${q}`);
      assert.ok(Array.isArray(res.data.issues));
    }
  });

  it('keeps the FTS5 index synchronized on create, edit, comment edit/delete, and entity deletion', async () => {
    // 1. Issue create -> update -> comment add -> comment edit -> comment delete -> issue delete
    const created = await call('admin', '/api/projects/ALPHA/issues', {
      method: 'POST',
      body: { summary: '同期テスト初期件名', description: '初期本文' },
    });
    const issueKey = created.data.issue.issue_key as string;

    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('初期件名')}`)).data.issues.some(
        (i: { issue_key: string }) => i.issue_key === issueKey
      ),
      true
    );

    assert.equal(
      (await call('admin', `/api/issues/${issueKey}`, { method: 'PATCH', body: { summary: '同期テスト改訂件名' } })).status,
      200
    );
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('初期件名')}`)).data.issues.some(
        (i: { issue_key: string }) => i.issue_key === issueKey
      ),
      false
    );
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('改訂件名')}`)).data.issues.some(
        (i: { issue_key: string }) => i.issue_key === issueKey
      ),
      true
    );

    const cm = await call('admin', `/api/issues/${issueKey}/comments`, { method: 'POST', body: { content: '暗号化トークンを追加' } });
    assert.equal(cm.status, 200);
    const commentId = cm.data.commentId as number;
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('暗号化')}`)).data.issues.some(
        (i: { issue_key: string }) => i.issue_key === issueKey
      ),
      true
    );

    assert.equal(
      (await call('admin', `/api/issues/${issueKey}/comments/${commentId}`, { method: 'PATCH', body: { content: '署名検証に変更' } }))
        .status,
      200
    );
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('暗号化')}`)).data.issues.some(
        (i: { issue_key: string }) => i.issue_key === issueKey
      ),
      false
    );
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('署名検証')}`)).data.issues.some(
        (i: { issue_key: string }) => i.issue_key === issueKey
      ),
      true
    );

    assert.equal((await call('admin', `/api/issues/${issueKey}/comments/${commentId}`, { method: 'DELETE' })).status, 200);
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('署名検証')}`)).data.issues.some(
        (i: { issue_key: string }) => i.issue_key === issueKey
      ),
      false
    );

    assert.equal((await call('admin', `/api/issues/${issueKey}`, { method: 'DELETE' })).status, 200);
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('改訂件名')}`)).data.issues.some(
        (i: { issue_key: string }) => i.issue_key === issueKey
      ),
      false
    );

    // 2. Wiki update & delete
    const wiki = await call('admin', '/api/projects/ALPHA/wikis', {
      method: 'POST',
      body: { name: '障害対応手順', content: 'フェイルオーバー実行手順' },
    });
    assert.equal(wiki.status, 201);
    const wikiId = wiki.data.wiki.id as number;
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('ふぇいるおーばー')}`)).data.wikis.some(
        (w: { id: number }) => w.id === wikiId
      ),
      true
    );
    assert.equal(
      (await call('admin', `/api/projects/ALPHA/wikis/${wikiId}`, { method: 'PATCH', body: { content: 'リカバリ手順へ更新' } })).status,
      200
    );
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('フェイルオーバー')}`)).data.wikis.some(
        (w: { id: number }) => w.id === wikiId
      ),
      false
    );
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('りかばり')}`)).data.wikis.some(
        (w: { id: number }) => w.id === wikiId
      ),
      true
    );
    assert.equal((await call('admin', `/api/projects/ALPHA/wikis/${wikiId}`, { method: 'DELETE' })).status, 200);
    assert.equal(
      (await call('admin', `/api/search/quick?q=${encodeURIComponent('リカバリ')}`)).data.wikis.some(
        (w: { id: number }) => w.id === wikiId
      ),
      false
    );

    // 3. Document update & parent-cascade delete
    const parentDoc = await call('admin', '/api/projects/ALPHA/documents', {
      method: 'POST',
      body: { title: '親ドキュメント設計', content: '階層テスト親' },
    });
    const childDoc = await call('admin', '/api/projects/ALPHA/documents', {
      method: 'POST',
      body: { title: '子ドキュメント詳細', content: '階層テスト子固有語', parent_id: parentDoc.data.document.id },
    });
    assert.equal(childDoc.status, 201);
    assert.equal((await call('admin', `/api/search/quick?q=${encodeURIComponent('固有語')}`)).data.documents.length, 1);
    assert.equal((await call('admin', `/api/projects/ALPHA/documents/${parentDoc.data.document.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await call('admin', `/api/search/quick?q=${encodeURIComponent('固有語')}`)).data.documents.length, 0);
  });

  it('backfills pre-existing unindexed rows automatically and skips internal-only comments when is_internal exists', async () => {
    const freshDb = createMemoryDb();
    const freshApp = buildApp(freshDb);
    const { sqlite: freshSqlite, DB: freshD1 } = freshDb;

    freshSqlite
      .prepare(
        "INSERT INTO users (id, user_id, email, name, password_hash, role, status) VALUES (1, 'admin', 'a@b.test', '管理者', 'h', 'admin', 'active')"
      )
      .run();
    freshSqlite.prepare("INSERT INTO projects (id, project_key, name, created_by) VALUES (1, 'OLD', '既存案件', 1)").run();
    freshSqlite
      .prepare(
        "INSERT INTO issues (id, project_id, key_id, issue_key, summary, description, created_by) VALUES (1, 1, 1, 'OLD-1', '既存請求バッチ', '未インデックスの課題説明', 1)"
      )
      .run();
    freshSqlite
      .prepare(
        "INSERT INTO wikis (id, project_id, name, content, created_by, updated_by) VALUES (1, 1, '既存Wiki', '既存の設計ドキュメント', 1, 1)"
      )
      .run();
    freshSqlite
      .prepare(
        "INSERT INTO documents (id, project_id, title, content, created_by, updated_by) VALUES (1, 1, '既存仕様', '既存の仕様本文', 1, 1)"
      )
      .run();

    // Confirm index is initially empty, then first search triggers automatic backfill.
    assert.equal((freshSqlite.prepare('SELECT COUNT(*) AS c FROM search_index_meta').get() as { c: number }).c, 0);

    const apiKey = issueApiKey(freshSqlite, 1);
    const res = await freshApp.request(`/api/search/quick?q=${encodeURIComponent('既存')}`, {
      headers: { 'X-API-Key': apiKey },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.issues.length, 1);
    assert.equal(res.data.wikis.length, 1);
    assert.equal(res.data.documents.length, 1);
    assert.equal(res.data.projects.length, 1);

    // Verify bounded backfill returns 0 on subsequent check once everything is indexed.
    assert.equal(await ensureSearchIndexBackfilled(freshD1), 0);

    // reindexIssue excludes internal-only comments from FTS while keeping public comments searchable.
    freshSqlite
      .prepare("INSERT INTO issue_comments (issue_id, content, is_internal) VALUES (1, '公開コメント用語', 0), (1, '社内限定秘密メモ', 1)")
      .run();
    await reindexIssue(freshD1, 1);

    const pubHit = await freshApp.request(`/api/search/quick?q=${encodeURIComponent('公開コメント用語')}`, {
      headers: { 'X-API-Key': apiKey },
    });
    assert.equal(pubHit.data.issues.length, 1);

    const internalHit = await freshApp.request(`/api/search/quick?q=${encodeURIComponent('社内限定秘密メモ')}`, {
      headers: { 'X-API-Key': apiKey },
    });
    assert.equal(internalHit.data.issues.length, 0);
  });
});
