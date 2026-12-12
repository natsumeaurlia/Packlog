import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { terminalIo } from '../../cli/src/terminal.ts';
import type { Io } from '../../cli/src/io.ts';
import { integrity, migrationDigest } from '../../cli/src/release.ts';
import { updateCommand } from '../../cli/src/update.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const before = { version: '3.1.1', buildId: crypto.randomUUID(), distribution: 'official' };
const after = { version: '3.1.10', buildId: crypto.randomUUID(), distribution: 'official' };
const html = (build: typeof before) =>
  `<meta name="tasklog-build" content="${build.buildId}"><script type="module" src="/assets/index.js"></script>`;
const commit = 'a'.repeat(40);

function pack() {
  const dir = mkdtempSync(path.join(tmpdir(), 'tasklog-test-'));
  try {
    const server = path.join(dir, 'package/dist/server');
    for (const sub of ['migrations', 'ssr', 'client']) mkdirSync(path.join(server, sub), { recursive: true });
    writeFileSync(path.join(server, 'migrations/one.sql'), 'SELECT 1;');
    writeFileSync(path.join(server, 'client/index.html'), html(after));
    writeFileSync(
      path.join(server, 'ssr/wrangler.json'),
      JSON.stringify({
        main: 'index.js',
        vars: { WORKERS_AI_MODEL: 'model' },
        d1_databases: [{ binding: 'DB' }],
        r2_buckets: [{ binding: 'STORAGE' }],
      })
    );
    writeFileSync(path.join(dir, 'package/package.json'), JSON.stringify({ name: 'tasklog-cli', version: after.version }));
    const bytes = execFileSync('tar', ['-czf', '-', '-C', dir, 'package']);
    return { bytes, migrations: migrationDigest(path.join(server, 'migrations')).digest };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const { bytes, migrations } = pack();

type Failure = 'revoked' | 'db' | 'download' | 'drift' | 'proof' | 'cutover' | 'health' | 'timeout' | 'manual' | 'changed';
async function fixture(failure?: Failure) {
  const { sqlite } = await seededEnv();
  const actor = userIdOf(sqlite, 'admin');
  sessionCookieFor(sqlite, actor);
  sqlite.prepare('INSERT INTO update_operators VALUES(?)').run(actor);
  sqlite.prepare("INSERT INTO update_install(id,worker_version,build_id) VALUES(1,'original',?)").run(before.buildId);
  sqlite.exec("CREATE TABLE d1_migrations(name TEXT); INSERT INTO d1_migrations VALUES ('one.sql')");
  if (failure === 'db') sqlite.exec("INSERT INTO d1_migrations VALUES('two.sql')");
  let current = 'original';
  const errors: string[] = [];
  const switches: string[] = [];
  let uploads = 0;
  const passed = (value: unknown = '') => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
  const io: Io = {
    ...terminalIo(),
    env: {
      TASKLOG_WORKER: 'worker',
      TASKLOG_ORIGIN: 'https://tasklog.example',
      TASKLOG_DATABASE_ID: 'database',
      TASKLOG_BUCKET: 'bucket',
      CLOUDFLARE_ACCOUNT_ID: 'account',
      CLOUDFLARE_API_TOKEN: 'test',
      GITHUB_RUN_ID: 'run',
    },
    out: () => {},
    err: (message: string) => errors.push(message),
    sleep: () => Promise.resolve(),
    run(program, args, _capture, env) {
      const command = args.join(' ');
      if (program === 'gh') {
        if (args[1] === 'list') return passed('v4.0.0\nv3.1.2\nv3.1.10\nv3.1.11-rc.1');
        if (args[1] === 'view') return passed(args[2]);
        if (args[0] === 'api') return passed(commit);
        if (args[1] === 'download') {
          const build = args[2] === 'v' + after.version ? after : before;
          writeFileSync(
            args.at(-1)!,
            JSON.stringify({
              format: 1,
              ...build,
              commit,
              integrity: integrity(bytes),
              migrations,
              from: failure === 'manual' ? null : before.version,
            })
          );
          return passed();
        }
        if (args[0] === 'attestation' && args.includes(commit)) return failure === 'proof' ? { ...passed(), status: 1 } : passed();
      }
      if (program === 'tar') {
        execFileSync('tar', args);
        return passed();
      }
      if (program === 'npx') {
        if (command.includes('deployments status')) return passed({ versions: [{ version_id: current, percentage: 100 }] });
        if (command.includes('versions view'))
          return passed({
            resources: {
              bindings: [
                { name: 'DB', type: 'd1', database_id: 'database' },
                { name: 'STORAGE', type: 'r2_bucket', bucket_name: 'bucket' },
                { name: 'WORKERS_AI_MODEL', type: 'plain_text', text: failure === 'drift' ? 'different' : 'model' },
              ],
            },
          });
        if (command.includes('d1 execute'))
          return passed([
            { success: true, results: ['d1_migrations', 'wiki_revisions', 'issues', 'space_settings'].map((name) => ({ name })) },
          ]);
        if (command.includes('versions upload')) {
          uploads++;
          writeFileSync(env!.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: 'version-upload', version_id: 'uploaded' }));
          if (failure === 'cutover') sqlite.exec('DELETE FROM sessions');
          if (failure === 'changed') current = 'other';
          return passed();
        }
        if (command.includes('versions deploy')) {
          current = args[4].split('@')[0];
          switches.push(current);
          return passed();
        }
      }
      throw new Error('Unexpected command ' + program + ' ' + command);
    },
  };
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (input.startsWith('https://api.cloudflare.com/')) {
      const { sql, params } = JSON.parse(String(init?.body));
      const results = sqlite.prepare(sql).all(...params);
      return Response.json({ success: true, result: [{ success: true, results }] });
    }
    if (input.startsWith('https://registry.npmjs.org/')) return new Response(failure === 'download' ? 'bad' : bytes);
    const build = current === 'uploaded' ? after : before;
    if (build === after && failure === 'timeout') throw new Error('timeout');
    if (build === after && failure === 'health') return new Response(null, { status: 500 });
    if (input.endsWith('/api/health') || input.endsWith('/api/bootstrap'))
      return Response.json({ service: 'tasklog', status: 'ok', build });
    if (input.endsWith('index.js')) return new Response(build.buildId, { headers: { 'Content-Type': 'application/javascript' } });
    return new Response(html(build));
  }) as typeof fetch;
  const id = crypto.randomUUID();
  function queue() {
    sqlite
      .prepare(
        `INSERT INTO update_jobs (id,candidate_id,actor,session_id,source_worker,source_build,target_version,target_build,integrity,status)
      SELECT ?,candidate_id,?,(SELECT id FROM sessions WHERE user_id=?),worker_version,build_id,target_version,target_build,integrity,'queued'
      FROM update_install`
      )
      .run(id, actor, actor);
    if (failure === 'revoked') sqlite.exec('DELETE FROM update_operators');
  }
  return {
    queue,
    switches,
    errors,
    uploads: () => uploads,
    check: () => updateCommand(['--check'], io),
    apply: () => updateCommand(['--job', id], io),
    installed: () => sqlite.prepare('SELECT * FROM update_install').get()!,
    job: () => sqlite.prepare('SELECT * FROM update_jobs').get()!,
  };
}

describe('operator CI', () => {
  it('publishes only a verified patch, then applies a queued job exactly once and updates the receipt', async () => {
    const f = await fixture();
    assert.equal(await f.check(), 0, f.errors.join());
    assert.equal(f.installed().target_version, after.version);
    assert.equal(f.uploads(), 0);
    f.queue();
    assert.equal(await f.apply(), 0, f.errors.join());
    assert.equal(f.job().status, 'done');
    assert.equal(f.installed().worker_version, 'uploaded');
    assert.equal(f.installed().candidate_id, null);
    assert.equal(await f.apply(), 1);
    assert.deepEqual(f.switches, ['uploaded']);
  });
  it('holds back missing provenance, hash mismatch, migrations, configuration drift and manual releases', async () => {
    for (const reason of ['db', 'download', 'drift', 'proof', 'manual'] as const) {
      const f = await fixture(reason);
      assert.equal(await f.check(), reason === 'manual' ? 0 : 1, reason);
      assert.equal(f.installed().candidate_id, null);
      assert.equal(f.installed().reason, reason === 'manual' ? 'manual' : 'check');
      assert.equal(f.uploads(), 0);
    }
  });
  it('rechecks authority and the live deployment after upload', async () => {
    for (const reason of ['revoked', 'cutover', 'changed'] as const) {
      const f = await fixture(reason);
      assert.equal(await f.check(), 0, f.errors.join());
      f.queue();
      assert.equal(await f.apply(), 1);
      assert.equal(f.job().status, 'failed');
      assert.deepEqual(f.switches, []);
      assert.equal(f.uploads(), reason === 'revoked' ? 0 : 1);
    }
  });
  it('restores a verified previous version on definite failure and preserves the lock on uncertain status', async () => {
    for (const reason of ['health', 'timeout'] as const) {
      const f = await fixture(reason);
      assert.equal(await f.check(), 0, f.errors.join());
      f.queue();
      assert.equal(await f.apply(), 1);
      assert.equal(f.job().status, reason === 'health' ? 'restored' : 'unknown', f.errors.join());
      assert.deepEqual(f.switches, reason === 'health' ? ['uploaded', 'original'] : ['uploaded']);
      assert.equal(f.installed().worker_version, 'original');
    }
  });
});
