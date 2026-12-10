import { describe, it, setSystemTime, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '../../server/auth.ts';
import { reindexIssue } from '../../server/jp-search.ts';
import { LINK_ROUTES } from '../../server/project-share.ts';
import { createMemoryBucket, seededApiKey } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { METHODS, createRouteApp, loadApiRoutes, routeFilePattern } from '../helpers/route-app.ts';

const ORIGIN = 'http://localhost:8787';
const PASSWORD = 'correct horse';
const ROUTES = await loadApiRoutes();

const SAMPLE: Partial<Record<string, string>> = {
  id: '1',
  token: 'x'.repeat(20),
  wiki: 'Home',
  path: 'no/such',
  userId: '1',
  resource: 'commits',
};
const concrete = (p: string) =>
  p
    .replace(/:(\w+)(\{\.\+\})?/g, (_, name: string) => (name !== 'key' ? SAMPLE[name]! : p.startsWith('/api/issues/') ? 'TASK-1' : 'TASK'))
    .replaceAll('*', 'nothing');

async function setup() {
  const { env, sqlite } = await seededEnv({ STORAGE: createMemoryBucket(), APP_URL: ORIGIN });
  const app = createRouteApp(env, ROUTES);
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const admin = as('admin');
  const adminCall = (method: string, url: string, body?: unknown) => app.request(url, { method, headers: admin, body });
  const one = <T = Record<string, unknown>>(sql: string, ...args: (string | number)[]) => sqlite.prepare(sql).get(...args) as T;
  const count = (sql: string, ...args: (string | number)[]) => one<{ n: number }>(`SELECT COUNT(*) AS n ${sql}`, ...args).n;
  const exhaust = (key: string, n: number) =>
    sqlite
      .prepare(
        "INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES (?, ?, '2999-01-01 00:00:00') ON CONFLICT(bucket_key) DO UPDATE SET count = excluded.count"
      )
      .run(key, n);

  async function link(body: Record<string, unknown> = {}, ip = '203.0.113.1') {
    const made = await adminCall('POST', '/api/projects/TASK/shares', body);
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const open = (password?: string, from = ip, origin = ORIGIN, query = '', extra: Record<string, string> = {}) =>
      app.request(`/api/auth/share-link${query}`, {
        method: 'POST',
        headers: { Origin: origin, 'CF-Connecting-IP': from, ...extra },
        body: { token: made.data.token, password },
      });
    const opened = await open(body.password as string | undefined);
    const headers = { Cookie: String(opened.headers.get('Set-Cookie')).split(';')[0], Origin: ORIGIN, 'CF-Connecting-IP': ip };
    const call = (method: string, url: string, payload?: unknown, extra: Record<string, string> = {}) =>
      app.request(url, { method, headers: { ...headers, ...extra }, body: payload });
    return { ...made.data, open, opened, headers, call };
  }

  async function content() {
    const ids: Record<string, number> = {};
    for (const key of ['TASK', 'WEB']) {
      await adminCall('POST', `/api/projects/${key}/wikis`, { name: `Guide-${key}`, content: `wiki of ${key}` });
      ids[`${key}wiki`] = one<{ id: number }>('SELECT id FROM wikis WHERE name = ?', `Guide-${key}`).id;
      ids[`${key}doc`] = (
        await adminCall('POST', `/api/projects/${key}/documents`, { title: `Doc-${key}`, content: `doc of ${key}` })
      ).data.document.id;
      ids[`${key}file`] = (
        await adminCall('POST', `/api/projects/${key}/files/upload`, {
          filename: `note-${key}.txt`,
          content_base64: Buffer.from(`file of ${key}`).toString('base64'),
        })
      ).data.attachment.id;
    }
    await adminCall('POST', '/api/projects/TASK/wikis', { name: 'Secret', content: 'internal secret', is_internal: true });
    await adminCall('POST', '/api/issues/TASK-1/comments', { content: 'internal secret', is_internal: true });
    return ids;
  }

  return { env, sqlite, app, admin, adminCall, as, one, count, exhaust, link, content };
}

describe('project share links', () => {
  it('answers a link session like an anonymous request on every route left out of LINK_ROUTES', async () => {
    const served: string[] = [];
    const differs: string[] = [];
    // One instant for every call, so that an answer carrying the time, such as the health check, compares equal.
    setSystemTime(new Date());
    try {
      for (const [pattern, module] of Object.entries(ROUTES)) {
        for (const method of METHODS.filter((m) => module[m])) {
          const route = `${method} ${pattern}`;
          served.push(route);
          // A write changes the data, so each caller starts from a database of its own.
          const answer = async (link: boolean) => {
            const w = await setup();
            const headers = link ? (await w.link()).headers : { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.1' };
            const body = method === 'GET' || method === 'DELETE' ? undefined : {};
            const res = await w.app.request(concrete(pattern), { method, headers, body });
            return `${res.status} ${JSON.stringify(res.data)}`;
          };
          const [anon, link] = [await answer(false), await answer(true)];
          if (!LINK_ROUTES.has(route) && link !== anon) differs.push(`${route}: ${anon} | ${link}`);
        }
      }
    } finally {
      setSystemTime();
    }
    assert.ok(served.includes('PATCH /api/projects/:key/*') && served.length > 180);
    assert.deepEqual(differs, []);
    assert.deepEqual(
      [...LINK_ROUTES].filter((route) => !served.includes(route) || !route.startsWith('GET ')),
      []
    );
  }, 120_000);

  it('sweeps every file the router serves', () => {
    assert.deepEqual(
      ['api/x.prod.ts', 'api/x.js', 'api/x/[id].dev.mts', 'api/_lib/y.ts', 'api/.hidden/y.ts', 'api/notes.md'].map(routeFilePattern),
      ['/api/x', '/api/x', '/api/x/:id', null, null, null]
    );
  });

  it('answers a link that writes as it answers nobody, and changes nothing', async () => {
    const w = await setup();
    const ids = await w.content();
    const link = await w.link();
    const nobody = { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.1' };
    const tables = ['issues', 'issue_comments', 'issue_relations', 'wikis', 'documents', 'attachments'];
    const counts = () => tables.map((table) => w.count(`FROM ${table}`));
    const before = counts();
    for (const [method, url, body] of [
      ['POST', '/api/projects/TASK/issues', { summary: 'x' }],
      ['POST', '/api/issues/TASK-1/comments', { content: 'x' }],
      ['POST', '/api/issues/TASK-1/relations', { related_issue_key: 'TASK-2' }],
      ['POST', '/api/projects/TASK/wikis', { name: 'x', content: 'x' }],
      ['DELETE', `/api/projects/TASK/documents/${ids.TASKdoc}`],
      ['POST', '/api/projects/TASK/files/upload', { filename: 'x.txt', content_base64: 'eA==' }],
      ['DELETE', `/api/attachments/${ids.TASKfile}`],
    ] as const) {
      const [byLink, byNobody] = [await link.call(method, url, body), await w.app.request(url, { method, headers: nobody, body })];
      assert.deepEqual([byLink.status, byLink.data], [401, byNobody.data], `${method} ${url}`);
    }
    assert.deepEqual(counts(), before);
  });

  it('keeps a link inside its project', async () => {
    const w = await setup();
    const ids = await w.content();
    const link = await w.link();
    const web1 = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'WEB-1'").id;
    for (const url of [
      '/api/projects/WEB',
      '/api/issues/WEB-1',
      `/api/issues/${web1}`,
      `/api/projects/TASK/wikis/${ids.WEBwiki}`,
      `/api/projects/TASK/documents/${ids.WEBdoc}`,
      `/api/attachments/${ids.WEBfile}/download`,
    ]) {
      assert.equal((await link.call('GET', url)).status, 404, url);
    }
    await w.adminCall('POST', '/api/projects/WEB/milestones', { name: 'Launch', release_due_date: '2026-12-31' });
    await w.adminCall('POST', '/api/projects/WEB/issues', { summary: 'no dates' });
    const ganttKeys = async (projects: string) => {
      const { issues, undatedIssues, milestones } = (await link.call('GET', `/api/gantt?projects=${projects}`)).data;
      return [...new Set([...issues, ...undatedIssues, ...milestones].map((i: { project_key: string }) => i.project_key))];
    };
    assert.deepEqual(await ganttKeys('WEB'), []);
    assert.deepEqual(await ganttKeys('TASK,WEB'), ['TASK']);
  });

  it('shows no member address, repository, other project or internal note on the view routes', async () => {
    const w = await setup();
    const ids = await w.content();
    w.sqlite.exec(`
      INSERT INTO github_event_issues (project_id, issue_key, event_id) SELECT project_id, 'TASK-1', id FROM github_events WHERE sha = 'c91e04b';
      INSERT INTO activities (project_id, type, content_json) SELECT project_id, 12, '{"sha":"c91e04b"}' FROM github_events WHERE sha = 'c91e04b';
      INSERT INTO issue_comments (issue_id, content, created_at, updated_at) SELECT id, '**GitHub Commit \`deadbee\`**: [詳細を見る](https://git.example/app/commit/deadbee)
> fixes TASK-1 hidden-branch', datetime('now'), datetime('now') FROM issues WHERE issue_key = 'TASK-1';
      INSERT INTO activities (project_id, type, issue_id, comment_id, content_json) SELECT i.project_id, 2, i.id, c.id, json_object('comment', c.content, 'via', 'github')
        FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE c.content LIKE '%hidden-branch';
      INSERT INTO issue_comments (issue_id, content, created_by) SELECT i.id, '**GitHub Pull Request #7 merged**: imported feedbee', u.id
        FROM issues i, users u WHERE i.issue_key = 'TASK-1' AND u.user_id = 'admin';
    `);
    const task1 = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    await w.adminCall('POST', '/api/issues/TASK-1/comments', { content: 'a public comment' });
    await w.adminCall('POST', '/api/projects/TASK/files/upload', { filename: 'spec.txt', content_base64: 'eA==', issue_id: task1 });
    await w.adminCall('POST', '/api/projects/TASK/templates', { name: 'Bug', description_template: 'template-only steps' });
    await w.adminCall('POST', '/api/issues/TASK-1/watch');
    const view = await w.link();
    const paths: Record<string, string> = {
      'GET /api/bootstrap': '/api/bootstrap',
      'GET /api/projects/:key': '/api/projects/TASK',
      'GET /api/projects/:key/home': '/api/projects/TASK/home',
      'GET /api/projects/:key/issues': '/api/projects/TASK/issues',
      'GET /api/issues/:key': '/api/issues/TASK-1',
      'GET /api/gantt': '/api/gantt',
      'GET /api/projects/:key/wikis': '/api/projects/TASK/wikis?q=Cloudflare',
      'GET /api/projects/:key/wikis/:wiki{.+}': '/api/projects/TASK/wikis/Guide-TASK',
      'GET /api/projects/:key/documents': '/api/projects/TASK/documents',
      'GET /api/projects/:key/documents/:id': `/api/projects/TASK/documents/${ids.TASKdoc}`,
      'GET /api/projects/:key/files': '/api/projects/TASK/files',
      'GET /api/attachments/:id/download': `/api/attachments/${ids.TASKfile}/download`,
    };
    assert.deepEqual(Object.keys(paths), [...LINK_ROUTES]);
    const tables = (
      w.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'rate_limits'").all() as { name: string }[]
    ).map(({ name }) => name);
    const rows = () => Object.fromEntries(tables.map((table) => [table, w.sqlite.prepare(`SELECT * FROM "${table}"`).all()]));
    const before = rows();
    const needles = [
      '@tasklog.example',
      'WEB-',
      'コーポレートサイト刷新',
      'of WEB',
      'internal secret',
      'c91e04b',
      'deadbee',
      'feedbee',
      'template-only',
    ];
    for (const [route, url] of Object.entries(paths)) {
      const res = await view.call('GET', url);
      assert.equal(res.status, 200, route);
      const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      for (const needle of needles) {
        assert.ok(!text.includes(needle), `${route} shows ${needle}`);
      }
    }
    assert.deepEqual(rows(), before, 'a view writes nothing');
    const found = (await view.call('GET', paths['GET /api/projects/:key/wikis'])).data.wikis;
    assert.deepEqual(
      found.map((page: { name: string }) => page.name),
      ['Cloudflareデプロイ手順']
    );
    const meta = (await view.call('GET', '/api/projects/TASK')).data;
    assert.deepEqual([...new Set(meta.members.map((m: { email: string; pinned: number }) => `${m.email}${m.pinned}`))], ['0']);
    assert.deepEqual([meta.githubRepos, meta.templates], [[], []]);
    assert.equal(meta.project.my_role, 'guest');
    const full = (await w.adminCall('GET', '/api/projects/TASK')).data;
    assert.deepEqual([full.githubRepos.length, full.templates.length, full.project.pinned], [1, 1, 1]);
    const watched = [await view.call('GET', '/api/issues/TASK-1'), await w.adminCall('GET', '/api/issues/TASK-1')];
    assert.deepEqual(
      watched.map((res) => res.data.watchers.length),
      [0, 1]
    );
    assert.match(JSON.stringify((await w.adminCall('GET', '/api/issues/TASK-1')).data.githubEvents), /c91e04b/);
    assert.match(JSON.stringify((await w.adminCall('GET', '/api/projects/TASK/home')).data.activities), /c91e04b/);

    assert.equal((await w.adminCall('GET', '/api/projects/TASK/wikis/Secret')).status, 200);
    assert.equal((await view.call('GET', '/api/projects/TASK/wikis/Secret')).status, 404);
    const note = w.one<{ id: number }>("SELECT id FROM issue_comments WHERE content = 'internal secret'").id;
    assert.equal((await w.adminCall('DELETE', `/api/issues/TASK-1/comments/${note}`)).status, 200);
    assert.equal((await w.adminCall('DELETE', '/api/projects/TASK/wikis/Secret')).status, 200);
    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(userIdOf(w.sqlite, 'suzuki'));
    const suzuki = (url: string) => w.app.request(url, { headers: w.as('suzuki') });
    for (const url of ['/api/issues/TASK-1', '/api/projects/TASK/home']) {
      assert.match(JSON.stringify((await suzuki(url)).data), /deadbee/, url);
    }
    assert.match(JSON.stringify((await suzuki('/api/issues/TASK-1')).data.comments), /feedbee/);
    for (const home of [await view.call('GET', paths['GET /api/projects/:key/home']), await suzuki(paths['GET /api/projects/:key/home'])]) {
      assert.deepEqual(
        home.data.activities.filter((a: { content: { is_internal?: number } }) => a.content.is_internal),
        []
      );
    }
    assert.equal((await view.call('GET', '/api/projects/TASK/wikis/Secret')).status, 404);
    assert.equal((await view.call('GET', paths['GET /api/attachments/:id/download'])).data, 'file of TASK');

    const issueId = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    const plan = { filename: 'plan.txt', issue_id: issueId, content_base64: Buffer.from('plan').toString('base64') };
    const planId = (await w.adminCall('POST', '/api/projects/TASK/files/upload', plan)).data.attachment.id;
    await w.adminCall('POST', '/api/issues/TASK-1/comments', { content: `[plan](/api/attachments/${planId}/download)`, is_internal: true });
    for (const get of [(url: string) => view.call('GET', url), suzuki]) {
      const listed = (await get('/api/issues/TASK-1')).data.attachments.map((a: { id: number }) => a.id);
      assert.ok(listed.includes(planId), 'an internal note that quotes a public file hides nothing');
      assert.equal((await get(`/api/attachments/${planId}/download`)).status, 200);
    }
  });

  it('hides from every guest the files of the comment box until their uploader puts them in public text', async () => {
    const w = await setup();
    const view = await w.link();
    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(userIdOf(w.sqlite, 'suzuki'));
    w.sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = 'tanaka'").run();
    const issue_id = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    const md = (id: number) => `![f](/api/attachments/${id}/download)`;
    const upload = async (headers: Record<string, string>, is_internal: boolean) =>
      (
        await w.app.request('/api/projects/TASK/files/upload', {
          method: 'POST',
          headers,
          body: { filename: 'f.txt', content_base64: Buffer.from('f').toString('base64'), issue_id, is_internal },
        })
      ).data.attachment.id as number;
    const comment = async (headers: Record<string, string>, content: string, is_internal = false) => {
      const res = await w.app.request('/api/issues/TASK-1/comments', { method: 'POST', headers, body: { content, is_internal } });
      assert.equal(res.status, 200, content);
      return res.data.commentId as number;
    };
    const files: Record<string, number> = {};
    for (const [name, flag] of [
      ['pasted', '1'],
      ['pastedAsTrue', 'true'],
    ]) {
      const form = new FormData();
      form.set('file', new File(['f'], 'f.txt'));
      form.set('issue_id', String(issue_id));
      form.set('is_internal', flag);
      files[name] = (
        await w.app.request('/api/projects/TASK/files/upload', { method: 'POST', headers: w.admin, body: form })
      ).data.attachment.id;
    }
    for (const name of ['noted', 'both', 'quotedByOthers', 'addedByEdit', 'described', 'quotedElsewhere']) {
      files[name] = await upload(w.admin, true);
    }
    files.publicQuoted = await upload(w.admin, false);
    const note = await comment(w.admin, `note ${md(files.noted)}`, true);
    const noteUrl = `/api/issues/TASK-1/comments/${note}`;
    assert.equal((await w.adminCall('PATCH', noteUrl, { content: `note, edited ${md(files.noted)}` })).status, 200);
    assert.equal((await w.adminCall('DELETE', noteUrl)).status, 200);
    await comment(w.admin, `note ${md(files.publicQuoted)} ${md(files.both)} ${md(files.quotedByOthers)}`, true);
    await comment(w.admin, `public ${md(files.both)}`);
    await comment(w.as('sato'), `quote ${md(files.quotedByOthers)}`);
    const later = await comment(w.admin, 'public, file added later');
    await w.adminCall('PATCH', `/api/issues/TASK-1/comments/${later}`, { content: `public ${md(files.addedByEdit)}` });
    await w.adminCall('PATCH', '/api/issues/TASK-1', { description: `spec ${md(files.described)}` });
    await w.adminCall('POST', '/api/issues/TASK-2/comments', { content: `see ${md(files.quotedElsewhere)}` });
    const guestOwn = await upload(w.as('suzuki'), true);

    const seen = async (call: (url: string) => Promise<{ status: number; data: any }>) => {
      const listed = (await call('/api/issues/TASK-1')).data.attachments.map((a: { id: number }) => a.id);
      const shown: string[] = [];
      for (const [name, id] of Object.entries({ ...files, guestOwn })) {
        const status = (await call(`/api/attachments/${id}/download`)).status;
        assert.equal(listed.includes(id), status === 200, name);
        if (status === 200) shown.push(name);
      }
      for (const query of ['', '?keyword=TASK-1']) {
        const rows = (await call(`/api/projects/TASK/issues${query}`)).data.issues;
        assert.equal(rows.find((i: { issue_key: string }) => i.issue_key === 'TASK-1').attachment_count, listed.length, query);
      }
      return shown;
    };
    const everything = [
      'pasted',
      'pastedAsTrue',
      'noted',
      'both',
      'quotedByOthers',
      'addedByEdit',
      'described',
      'quotedElsewhere',
      'publicQuoted',
      'guestOwn',
    ];
    const shown = (...mine: string[]) =>
      everything.filter((n) => !['pasted', 'pastedAsTrue', 'noted', 'quotedByOthers', 'guestOwn'].includes(n) || mine.includes(n));
    const as = (handle: string) => (url: string) => w.app.request(url, { headers: w.as(handle) });
    assert.deepEqual(await seen((url) => view.call('GET', url)), shown());
    assert.deepEqual(await seen(as('suzuki')), shown('guestOwn'), 'project guest');
    assert.deepEqual(await seen(as('tanaka')), shown(), 'space guest');
    assert.deepEqual(await seen(as('admin')), everything);

    await w.adminCall('POST', '/api/projects/TASK/wikis', { name: 'Public', content: 'x' });
    const wiki_id = w.one<{ id: number }>("SELECT id FROM wikis WHERE name = 'Public'").id;
    const body = { filename: 'w.txt', content_base64: 'eA==', issue_id, wiki_id, is_internal: true };
    const { data } = await w.app.request('/api/projects/TASK/files/upload', { method: 'POST', headers: w.as('suzuki'), body });
    const onPage = async (call: (url: string) => Promise<{ data: any }>) =>
      (await call('/api/projects/TASK/wikis/Public')).data.attachments.some((a: { id: number }) => a.id === data.attachment.id);
    const readers = [(url: string) => view.call('GET', url), as('tanaka'), as('suzuki'), as('sato')];
    assert.deepEqual(await Promise.all(readers.map(onPage)), [false, false, true, true]);
  });

  it('shows a link no wiki history, and no guest what a page said while it was internal', async () => {
    const w = await setup();
    const view = await w.link();
    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(userIdOf(w.sqlite, 'suzuki'));
    const suzuki = (url: string) => w.app.request(url, { headers: w.as('suzuki') });
    await w.adminCall('POST', '/api/projects/TASK/wikis', { name: 'Secret-Plan', content: 'INTERNAL-V1', is_internal: true });
    await w.adminCall('PATCH', '/api/projects/TASK/wikis/Secret-Plan', { content: 'INTERNAL-V2' });
    await w.adminCall('PATCH', '/api/projects/TASK/wikis/Secret-Plan', { name: 'Plan', content: 'PUBLIC-V3', is_internal: false });
    await w.adminCall('POST', '/api/projects/TASK/wikis', { name: 'Later-Secret', content: 'x' });
    await w.adminCall('PATCH', '/api/projects/TASK/wikis/Later-Secret', { is_internal: true });

    const page = await view.call('GET', '/api/projects/TASK/wikis/Plan');
    assert.equal(page.status, 200);
    assert.deepEqual(page.data.revisions, []);
    assert.ok(!JSON.stringify(page.data).includes('INTERNAL-V'));
    const guestRevisions: { content: string }[] = (await suzuki('/api/projects/TASK/wikis/Plan')).data.revisions;
    assert.deepEqual(
      guestRevisions.map((r) => r.content),
      ['PUBLIC-V3']
    );
    w.sqlite
      .prepare("INSERT INTO activities (project_id, type, content_json) SELECT id, 1, ? FROM projects WHERE project_key = 'TASK'")
      .run(`{"deeper than SQLite reads":${'['.repeat(1500)}${']'.repeat(1500)}}`);
    for (const home of [await view.call('GET', '/api/projects/TASK/home'), await suzuki('/api/projects/TASK/home')]) {
      assert.equal(home.status, 200);
      assert.match(JSON.stringify(home.data.activities), /deeper than SQLite reads/);
      assert.match(JSON.stringify(home.data.activities), /"Plan"/);
      assert.doesNotMatch(JSON.stringify(home.data.activities), /Secret/);
    }
    assert.match(
      JSON.stringify((await w.adminCall('GET', '/api/projects/TASK/home')).data.activities),
      /Secret-Plan.*Later-Secret|Later-Secret.*Secret-Plan/
    );
  });

  it('counts and searches for a link only the comments it is shown', async () => {
    const w = await setup();
    const view = await w.link();
    await w.adminCall('POST', '/api/issues/TASK-1/comments', { content: 'zebraquartz in a note', is_internal: true });
    w.sqlite
      .prepare(
        "INSERT INTO issue_comments (issue_id, content, created_by) SELECT id, '**GitHub zebraquartz**: x', NULL FROM issues WHERE issue_key = 'TASK-2'"
      )
      .run();
    for (const key of ['TASK-1', 'TASK-2'])
      await reindexIssue(w.env.DB, w.one<{ id: number }>('SELECT id FROM issues WHERE issue_key = ?', key).id);
    const keys = (res: { data: { issues: { issue_key: string }[] } }) => res.data.issues.map((i) => i.issue_key).sort();
    assert.deepEqual(keys(await w.adminCall('GET', '/api/projects/TASK/issues?keyword=zebraquartz')), ['TASK-2']);
    assert.deepEqual(keys(await view.call('GET', '/api/projects/TASK/issues?keyword=zebraquartz')), []);
    assert.deepEqual(keys(await view.call('GET', '/api/projects/TASK/issues?keyword=Cloudflare')), ['TASK-1']);
    const rows = (await view.call('GET', '/api/projects/TASK/issues')).data.issues;
    for (const key of ['TASK-1', 'TASK-2']) {
      const shown = (await view.call('GET', `/api/issues/${key}`)).data.comments.length;
      assert.equal(rows.find((i: { issue_key: string }) => i.issue_key === key).comment_count, shown, key);
    }
  });

  it("marks in 0018 the files their uploader's internal note holds and no public text does", async () => {
    const w = await setup();
    const issue_id = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    const ids: Record<string, number> = {};
    const names = ['noted', 'padded', 'suffixed', 'othersNote', 'alsoPublic', 'described', 'nowhere', 'uploaderDeleted'];
    for (const name of [...names, 'quotedElsewhere', 'describedElsewhere', 'quotedInWeb']) {
      ids[name] = (
        await w.adminCall('POST', '/api/projects/TASK/files/upload', { filename: `${name}.txt`, content_base64: 'eA==', issue_id })
      ).data.attachment.id;
    }
    const url = (id: number | string) => `/api/attachments/${id}/download`;
    const notedIds = [ids.noted, `000${ids.padded}`, `9${ids.suffixed}`, ids.alsoPublic, ids.described];
    const note = [...notedIds, ids.quotedElsewhere, ids.describedElsewhere, ids.quotedInWeb].map(url).join(' ');
    await w.adminCall('POST', '/api/issues/TASK-1/comments', { content: note, is_internal: true });
    await w.app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: w.as('sato'),
      body: { content: url(ids.othersNote), is_internal: true },
    });
    await w.adminCall('POST', '/api/issues/TASK-1/comments', { content: url(ids.alsoPublic) });
    await w.adminCall('PATCH', '/api/issues/TASK-1', { description: url(ids.described) });
    await w.adminCall('POST', '/api/issues/TASK-2/comments', { content: url(ids.quotedElsewhere) });
    await w.adminCall('PATCH', '/api/issues/TASK-2', { description: url(ids.describedElsewhere) });
    await w.adminCall('POST', '/api/issues/WEB-1/comments', { content: url(ids.quotedInWeb) });
    const gone = await w.adminCall('POST', '/api/issues/TASK-1/comments', { content: url(ids.uploaderDeleted), is_internal: true });
    w.sqlite.prepare('UPDATE attachments SET uploaded_by = NULL WHERE id = ?').run(ids.uploaderDeleted);
    w.sqlite.prepare('UPDATE issue_comments SET created_by = NULL WHERE id = ?').run(gone.data.commentId);
    const sql = readFileSync(`${import.meta.dirname}/../../db/migrations/0018_project_share_links.sql`, 'utf8');
    w.sqlite.exec(sql.split('--> statement-breakpoint').find((s) => s.includes('UPDATE attachments SET is_internal = 1'))!);
    const marked = (id: number) => w.one<{ is_internal: number }>('SELECT is_internal FROM attachments WHERE id = ?', id).is_internal;
    assert.deepEqual(Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, marked(id)])), {
      noted: 1,
      padded: 0,
      suffixed: 0,
      othersNote: 0,
      alsoPublic: 0,
      described: 0,
      nowhere: 0,
      uploaderDeleted: 1,
      quotedElsewhere: 0,
      describedElsewhere: 0,
      quotedInWeb: 1,
    });
  });

  it('leaves a file internal when the comment that makes it public is not stored', async () => {
    const w = await setup();
    const issue_id = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    const file = { filename: 'f.txt', content_base64: 'eA==', issue_id, is_internal: true };
    const { id } = (await w.adminCall('POST', '/api/projects/TASK/files/upload', file)).data.attachment;
    w.sqlite.exec("CREATE TRIGGER no_comment BEFORE INSERT ON issue_comments BEGIN SELECT RAISE(ABORT, 'no comment'); END");
    const quiet = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await w.adminCall('POST', '/api/issues/TASK-1/comments', { content: `/api/attachments/${id}/download` });
      assert.equal(res.status, 500);
    } finally {
      quiet.mockRestore();
    }
    assert.equal(w.one<{ is_internal: number }>('SELECT is_internal FROM attachments WHERE id = ?', id).is_internal, 1);
  });

  it('never opens settings, members, integrations, keys, exports or imports', async () => {
    const w = await setup();
    const link = await w.link();
    const issues = w.count('FROM issues');
    for (const [method, url] of [
      ['PATCH', '/api/projects/TASK'],
      ['DELETE', '/api/projects/TASK'],
      ['PATCH', '/api/projects/TASK/'],
      ['POST', '/api/projects/TASK/members'],
      ['POST', '/api/projects/TASK/webhooks'],
      ['POST', '/api/projects/TASK/git/repos'],
      ['POST', '/api/users/me/api-keys'],
      ['GET', '/api/projects/TASK/export/json'],
      ['POST', '/api/projects/TASK/import/csv'],
      ['POST', '/api/projects/TASK/issues/bulk'],
      ['POST', '/api/projects/TASK/shares'],
      ['POST', '/api/mcp'],
      ['GET', '/api/users'],
    ] as const) {
      assert.equal((await link.call(method, url, method === 'GET' ? undefined : { name: 'x' })).status, 401, `${method} ${url}`);
    }
    const csv = await link.call('GET', '/api/projects/TASK/issues?format=csv');
    assert.deepEqual([csv.status, csv.data.error.code], [403, 'FORBIDDEN']);
    assert.equal((await w.adminCall('GET', '/api/projects/TASK/issues?format=csv')).status, 200);
    assert.equal(w.one("SELECT name FROM projects WHERE project_key = 'TASK'").name, 'Tasklog コア開発');
    assert.equal(w.count('FROM issues'), issues);
  });

  it('ends a session when its link is deleted, it expires, or its proof or password changes', async () => {
    const w = await setup();
    const first = await w.link();
    assert.equal((await w.adminCall('DELETE', `/api/projects/TASK/shares/${first.link.id}`)).status, 200);
    assert.equal((await first.call('GET', '/api/projects/TASK')).status, 401);
    const reopened = await first.open();
    assert.equal(reopened.status, 404);
    assert.equal(reopened.data.error.code, 'SHARE_NOT_FOUND');

    const view = await w.link();
    const forged = { Cookie: view.headers.Cookie.replace(/[0-9a-f]{64}$/, 'a'.repeat(64)) };
    assert.equal((await view.call('GET', '/api/projects/TASK', undefined, forged)).status, 401);
    const later = String(Math.floor(Date.now() / 1000) + 120);
    const ahead = { Cookie: `tasklog_pshare=${view.token}.${later}.${await sha256Hex(`${view.token}:null:${later}`)}` };
    assert.equal((await view.call('GET', '/api/projects/TASK', undefined, ahead)).status, 401);
    assert.equal((await view.call('GET', '/api/projects/TASK')).status, 200);
    try {
      setSystemTime(new Date(Date.now() + 12 * 3600 * 1000 + 1000));
      assert.equal((await view.call('GET', '/api/projects/TASK')).status, 401);
    } finally {
      setSystemTime();
    }
    assert.equal((await w.adminCall('DELETE', `/api/projects/TASK/shares/${view.link.id}`)).status, 200);
    assert.equal((await view.call('GET', '/api/projects/TASK')).status, 401);

    const locked = await w.link({ password: PASSWORD });
    const cookie = /^tasklog_pshare=[0-9a-f]{48}\.\d+\.[0-9a-f]{64}; HttpOnly; SameSite=Lax; Path=\/api; Max-Age=43200$/;
    assert.match(String(locked.opened.headers.get('Set-Cookie')), cookie);
    const [token, issued, proof] = locked.headers.Cookie.split('=')[1].split('.');
    const moved = { Cookie: `tasklog_pshare=${token}.${Number(issued) + 1}.${proof}` };
    assert.equal((await locked.call('GET', '/api/projects/TASK', undefined, moved)).status, 401);
    assert.equal((await locked.call('GET', '/api/projects/TASK')).status, 200);
    w.sqlite.prepare("UPDATE project_share_links SET password_hash = password_hash || 'x' WHERE id = ?").run(locked.link.id);
    assert.equal((await locked.call('GET', '/api/projects/TASK')).status, 401);
  });

  it('asks for the password, limits guesses, and refuses other sites', async () => {
    const w = await setup();
    const locked = await w.link({ password: PASSWORD });
    const probe = await locked.open();
    assert.equal(probe.status, 401);
    assert.equal(probe.data.error.code, 'PASSWORD_REQUIRED');
    assert.equal(probe.headers.get('Set-Cookie'), null);
    assert.equal((await locked.open('wrong password')).data.error.code, 'INVALID_PASSWORD');
    const guesses = await Promise.all(Array.from({ length: 12 }, () => locked.open('wrong password', '203.0.113.9')));
    assert.deepEqual(
      guesses.map((g) => g.status).sort((a, b) => a - b),
      [...Array(10).fill(401), 429, 429]
    );
    const budget = () =>
      w.one<{ count: number }>('SELECT count FROM rate_limits WHERE bucket_key = ?', `pshare:pw:${locked.link.id}`).count;
    const spent = budget();
    assert.equal((await locked.open(PASSWORD, '203.0.113.2')).status, 200);
    assert.equal(budget(), spent);

    for (const query of ['', '?apiKey=pk_nothing']) {
      const crossSite = await locked.open(PASSWORD, '203.0.113.3', 'https://evil.example', query);
      assert.equal(crossSite.data.error.code, 'CSRF_REJECTED');
      assert.equal(crossSite.headers.get('Set-Cookie'), null);
    }
    // Another spelling of the exchange's path must not reach it unchecked, whatever the middleware reads the path from.
    for (const origin of ['https://evil.example', ORIGIN]) {
      const headers = { Origin: origin, 'CF-Connecting-IP': '203.0.113.7' };
      const alias = await w.app.request('/%61pi/auth/share-link', {
        method: 'POST',
        headers,
        body: { token: locked.token, password: PASSWORD },
      });
      assert.deepEqual([alias.status, alias.headers.get('Set-Cookie')], [404, null], origin);
    }
    for (const key of [{ 'X-API-Key': 'pk_nothing' }, { Authorization: 'Bearer nothing' }]) {
      const keyed = await locked.open(PASSWORD, '203.0.113.5', 'https://evil.example', '', key);
      assert.deepEqual([keyed.status, keyed.data.error?.code, keyed.headers.get('Set-Cookie')], [400, 'INVALID_INPUT', null]);
      assert.equal((await locked.call('GET', '/api/projects/TASK', undefined, key)).status, 401, JSON.stringify(key));
    }
    assert.equal((await locked.call('GET', '/api/projects/TASK?apiKey=pk_nothing')).status, 401);
  });

  it('answers 404 to a link on a path with an encoded unreserved character', async () => {
    const w = await setup();
    const view = await w.link();
    for (const path of ['/api/projects/T%41SK', '/api/%70rojects/TASK', '/api/issues/TASK%2D1']) {
      assert.equal((await view.call('GET', path)).status, 404, path);
    }
    const opened = await w.app.request('/api/%61uth/share-link', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.1' },
      body: { token: view.token },
    });
    assert.equal(opened.status, 404);
  });

  it('charges a refused password attempt to neither budget', async () => {
    const w = await setup();
    const locked = await w.link({ password: PASSWORD });
    const linkKey = `pshare:pw:${locked.link.id}`;
    const bucket = (key: string) => w.one<{ count: number } | null>('SELECT count FROM rate_limits WHERE bucket_key = ?', key)?.count ?? 0;
    const burst = await Promise.all(Array.from({ length: 20 }, () => locked.open(PASSWORD, '192.0.2.8')));
    assert.deepEqual(
      burst.map((res) => res.status).sort((a, b) => a - b),
      [...Array(10).fill(200), ...Array(10).fill(429)]
    );
    assert.deepEqual([bucket(`${linkKey}:192.0.2.8`), bucket(linkKey)], [0, 0]);

    w.exhaust(linkKey, 100);
    assert.equal((await locked.open(PASSWORD, '192.0.2.10')).status, 429);
    assert.deepEqual([bucket(`${linkKey}:192.0.2.10`), bucket(linkKey)], [0, 100]);
  });

  it('opens a link for a signed-in visitor as themselves, and tells one outside the project to sign out first', async () => {
    const w = await setup();
    const locked = await w.link({ password: PASSWORD });
    const open = (handle: string, token = locked.token) =>
      w.app.request('/api/auth/share-link', {
        method: 'POST',
        headers: { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.4', Cookie: sessionCookieFor(w.sqlite, userIdOf(w.sqlite, handle)) },
        body: { token },
      });
    const member = await open('sato');
    assert.deepEqual([member.status, member.data, member.headers.get('Set-Cookie')], [200, { project_key: 'TASK' }, null]);
    assert.equal((await open('sato', 'f'.repeat(48))).status, 404);
    w.sqlite.prepare('DELETE FROM project_members WHERE user_id = ?').run(userIdOf(w.sqlite, 'suzuki'));
    const outsider = await open('suzuki');
    assert.deepEqual([outsider.status, outsider.data.error.code, outsider.headers.get('Set-Cookie')], [409, 'SIGNED_IN', null]);
  });

  it('lets a signed-in user keep their own rights, and anyone sign out of a link', async () => {
    const w = await setup();
    const link = await w.link();
    // Signed in the way a browser is, since a request with an API key never reads the link cookie.
    const signedIn = {
      Cookie: `${sessionCookieFor(w.sqlite, userIdOf(w.sqlite, 'admin'))}; ${link.headers.Cookie}`,
      Origin: ORIGIN,
      'CF-Connecting-IP': '203.0.113.4',
    };
    const both = await w.app.request('/api/projects/WEB/issues', { method: 'POST', headers: signedIn, body: { summary: 'by the admin' } });
    assert.equal(both.status, 201);
    assert.equal(both.data.issue.created_by, userIdOf(w.sqlite, 'admin'));
    assert.equal(w.count("FROM rate_limits WHERE bucket_key LIKE 'pshare:%'"), 0);
    w.exhaust('pshare:read:203.0.113.4', 600);
    assert.equal((await w.app.request('/api/projects/TASK', { headers: signedIn })).status, 200);
    const out = await w.app.request('/api/auth/logout', { method: 'POST', headers: signedIn });
    assert.deepEqual(out.headers.getSetCookie(), [
      'tasklog_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      'tasklog_pshare=; Path=/api; Max-Age=0',
    ]);
    const alone = await link.call('POST', '/api/auth/logout');
    assert.deepEqual([alone.status, alone.headers.getSetCookie().at(-1)], [200, 'tasklog_pshare=; Path=/api; Max-Age=0']);
  });

  it('creates a link only from a JSON object, and reads its password whatever the content type says', async () => {
    const w = await setup();
    const create = (body: unknown, type = 'application/json') =>
      w.app.request('/api/projects/TASK/shares', { method: 'POST', headers: { ...w.admin, 'Content-Type': type }, body });
    for (const body of [undefined, new URLSearchParams('{"password": "correct horse"'), PASSWORD, [{ password: PASSWORD }], null]) {
      const res = await create(body);
      assert.equal(res.status, 400, String(body));
      assert.equal(res.data.error.code, 'INVALID_INPUT');
    }
    assert.equal(w.count('FROM project_share_links'), 0);
    assert.equal((await create({ password: PASSWORD }, 'text/plain')).status, 201);
    assert.equal(w.count('FROM project_share_links WHERE password_hash IS NOT NULL'), 1);
    assert.equal((await create({})).status, 201);
  });

  it('lets only project admins create, list and delete links', async () => {
    const w = await setup();
    const people = w.count('FROM users');
    const made = await w.link();
    assert.equal(w.count('FROM users'), people);
    assert.deepEqual({ ...made.link, created_at: '' }, { id: 1, has_password: false, created_by_name: '山田 太郎', created_at: '' });
    assert.match(made.share_path, /^#\/share\/project\/[0-9a-f]{48}$/);
    assert.equal(w.count('FROM project_share_links WHERE token_hash = ?', made.token), 0);
    assert.equal((await w.adminCall('POST', '/api/projects/TASK/shares', { password: '1234567' })).status, 400);

    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(userIdOf(w.sqlite, 'suzuki'));
    for (const handle of ['sato', 'suzuki']) {
      for (const [method, url] of [
        ['GET', ''],
        ['POST', ''],
        ['DELETE', '/1'],
      ]) {
        const res = await w.app.request(`/api/projects/TASK/shares${url}`, {
          method,
          headers: w.as(handle),
          body: method === 'POST' ? {} : undefined,
        });
        assert.equal(res.status, 403, `${handle} ${method}`);
      }
    }
    assert.deepEqual(
      (await w.adminCall('GET', '/api/projects/TASK/shares')).data.links.map((l: Record<string, unknown>) => ({ ...l, created_at: '' })),
      [{ id: 1, has_password: false, created_by_name: '山田 太郎', created_at: '' }]
    );
    assert.equal((await w.adminCall('DELETE', '/api/projects/WEB/shares/1')).status, 404);
    assert.equal(w.count('FROM project_share_links'), 1);
    assert.equal((await w.adminCall('DELETE', '/api/projects/TASK/shares/1')).status, 200);
    assert.deepEqual(
      w.sqlite
        .prepare("SELECT action, target FROM audit_logs WHERE action LIKE 'プロジェクト共有リンク%' ORDER BY id")
        .all()
        .map((r) => ({ ...r })),
      [
        { action: 'プロジェクト共有リンクを作成', target: 'TASK / 共有リンク #1' },
        { action: 'プロジェクト共有リンクを削除', target: 'TASK / 共有リンク #1' },
      ]
    );
    await w.link();
    assert.equal((await w.adminCall('DELETE', '/api/projects/TASK')).status, 200);
    assert.equal(w.count('FROM project_share_links'), 0);
  });

  it('limits reads and misses', async () => {
    const w = await setup();
    const view = await w.link({}, '203.0.113.8');
    w.exhaust('pshare:read:203.0.113.8', 600);
    assert.equal((await view.call('GET', '/api/projects/TASK')).status, 429);
    for (let i = 0; i < 30; i++) assert.equal((await view.open(undefined, '203.0.113.8')).status, 200);
    const miss = (ip = '203.0.113.6') =>
      w.app.request('/api/auth/share-link', {
        method: 'POST',
        headers: { Origin: ORIGIN, 'CF-Connecting-IP': ip },
        body: { token: 'f'.repeat(48) },
      });
    for (let i = 0; i < 30; i++) assert.equal((await miss()).status, 404);
    assert.equal((await miss()).status, 429);
    const burst = await Promise.all(Array.from({ length: 40 }, () => miss('203.0.113.4')));
    assert.deepEqual(
      burst.map((res) => res.status).sort((a, b) => a - b),
      [...Array(30).fill(404), ...Array(10).fill(429)]
    );
  });
});
