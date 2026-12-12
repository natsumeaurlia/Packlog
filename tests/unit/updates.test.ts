import { afterEach, beforeEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import * as bootstrap from '../../routes/api/bootstrap.ts';
import * as status from '../../routes/api/org/updates/index.ts';
import * as notice from '../../routes/api/org/updates/notice.ts';
import * as apply from '../../routes/api/org/updates/apply.ts';
import { BUILD, isPatch } from '../../spec/build.ts';
import { issueApiKey } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const base = '/api/org/updates';
const originalBuild = { ...BUILD };
const originalFetch = globalThis.fetch;
const body = { candidateId: 'patch' };
const Origin = 'http://localhost:8787';

async function fixture() {
  const { env, sqlite } = await seededEnv({ UPDATE_REPOSITORY: 'example/deploy', UPDATE_DISPATCH_TOKEN: 'test' });
  const app = createRouteApp(env, { '/api/bootstrap': bootstrap, [base]: status, [base + '/notice']: notice, [base + '/apply']: apply });
  const user = userIdOf(sqlite, 'admin');
  const other = userIdOf(sqlite, 'sato');
  const headers = { Cookie: sessionCookieFor(sqlite, user), Origin };
  const second = { Cookie: sessionCookieFor(sqlite, other), Origin };
  sqlite.prepare('INSERT INTO update_operators(user_id) VALUES (?), (?)').run(user, other);
  sqlite.exec(`INSERT INTO update_install(id,worker_version,build_id,candidate_id,target_version,target_build,integrity,checked_at)
    VALUES(1,'worker','source','patch','3.1.1','next','digest',unixepoch())`);
  function post(path: string, auth = headers, payload: Record<string, unknown> = body) {
    return app.request(base + '/' + path, { method: 'POST', headers: auth, body: payload });
  }
  return { sqlite, app, env, user, other, headers, second, post };
}

describe('operator updates', () => {
  beforeEach(() => {
    Object.assign(BUILD, { version: '3.1.0', buildId: 'source', distribution: 'official' });
    globalThis.fetch = (() => {
      throw new Error('unexpected outbound request');
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    Object.assign(BUILD, originalBuild);
    globalThis.fetch = originalFetch;
  });
  it('only allows newer stable patches in the same minor series', () => {
    for (const target of ['3.1.2', '3.1.10']) assert.ok(isPatch('3.1.1', target));
    for (const target of ['3.1.1', '3.1.0', '3.2.1', '4.1.1', '3.1.2-rc.1', '3.1.02', '3.1.2+x']) assert.ok(!isPatch('3.1.1', target));
  });
  it('requires a configured official build, an allowed admin, and a real browser session', async () => {
    const { sqlite, app, env, headers, second, user, post } = await fixture();
    assert.equal((await app.request(base)).status, 401);
    assert.equal((await post('apply', second)).status, 403);
    assert.equal((await post('apply', { ...headers, Origin: 'https://elsewhere.example' })).status, 403);
    assert.equal((await app.request(base, { headers: { 'X-API-Key': issueApiKey(sqlite, user) } })).status, 403);
    assert.equal((await app.request(base, { headers: { Authorization: 'Bearer ' + headers.Cookie.split('=')[1] } })).status, 403);
    const bootstrapState = async () => (await app.request('/api/bootstrap', { headers })).data;
    assert.equal((await bootstrapState()).canUpdate, true);
    Object.assign(BUILD, { distribution: 'custom' });
    assert.equal((await bootstrapState()).canUpdate, false);
    Object.assign(BUILD, { distribution: 'official' });
    sqlite.exec('DELETE FROM update_operators');
    assert.equal((await post('apply')).status, 403);
    sqlite.prepare('INSERT INTO update_operators VALUES(?)').run(user);
    Object.assign(env, { UPDATE_DISPATCH_TOKEN: undefined });
    assert.equal((await bootstrapState()).canUpdate, false);
    assert.equal((await post('apply')).status, 403);
  });
  it('claims each target once per user across sessions, independently of status reads', async () => {
    const { sqlite, app, headers, user, other, second, post } = await fixture();
    assert.equal((await app.request(base, { headers })).data.candidate.seen, false);
    const results = await Promise.all([post('notice'), post('notice', { Cookie: sessionCookieFor(sqlite, user), Origin })]);
    assert.deepEqual(
      results.map((x) => x.status).sort((a, b) => a - b),
      [200, 204]
    );
    assert.equal((await app.request(base, { headers })).data.candidate.seen, true);
    sqlite.prepare("UPDATE users SET role='admin' WHERE id=?").run(other);
    assert.equal((await post('notice', second)).status, 200);
    sqlite.exec("UPDATE update_install SET candidate_id='other'");
    assert.equal((await post('notice', headers, { candidateId: 'other' })).status, 204);
    sqlite.exec("UPDATE update_install SET target_version='3.1.2'");
    assert.equal((await post('notice', headers, { candidateId: 'other' })).status, 200);
  });
  it('never replaces a stale selection or accepts a caller-supplied target', async () => {
    const { post, headers, sqlite } = await fixture();
    assert.equal((await post('apply', headers, { ...body, url: 'https://example.test' })).status, 400);
    assert.equal((await post('apply', headers, { candidateId: 'unlisted' })).status, 409);
    for (const condition of ["target_version='3.2.0'", "target_version='3.1.1',build_id='other'", "build_id='source',checked_at=0"]) {
      sqlite.exec('UPDATE update_install SET ' + condition);
      assert.equal((await post('apply')).status, 409);
    }
    assert.equal(sqlite.prepare('SELECT * FROM update_jobs').get(), undefined);
  });
  it('dispatches only a job ID, once, even when two operators approve concurrently', async () => {
    const { post, other, sqlite, second, app, headers } = await fixture();
    sqlite.prepare("UPDATE users SET role='admin' WHERE id=?").run(other);
    const calls: unknown[] = [];
    globalThis.fetch = (async (url: string, options: RequestInit) => {
      calls.push([url, JSON.parse(String(options.body))]);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const [a, b] = await Promise.all([post('apply'), post('apply', second)]);
    assert.equal(a.status, 202);
    assert.deepEqual(a.data, b.data);
    assert.deepEqual(calls, [
      [
        'https://api.github.com/repos/example/deploy/actions/workflows/tasklog-update.yml/dispatches',
        { ref: 'main', inputs: { job_id: a.data.jobId } },
      ],
    ]);
    const snapshot = (await app.request(base, { headers })).data;
    assert.equal(snapshot.candidate, null);
    assert.equal(snapshot.history[0].status, 'queued');
    sqlite.exec("UPDATE update_install SET candidate_id='different'");
    assert.equal((await post('apply', headers, { candidateId: 'different' })).status, 409);
  });
  it('blocks retries on uncertain dispatch and records explicit rejection as failure', async () => {
    for (const [code, expected] of [
      [503, 'unknown'],
      [403, 'failed'],
    ] as const) {
      const { post, sqlite } = await fixture();
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return new Response(null, { status: code });
      }) as unknown as typeof fetch;
      const first = await post('apply');
      assert.deepEqual((await post('apply')).data, first.data);
      assert.equal(calls, 1);
      assert.equal(sqlite.prepare('SELECT status FROM update_jobs').get()?.status, expected);
    }
  });
});
