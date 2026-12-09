import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Io, Ran } from '../../cli/src/io.ts';
import { main } from '../../cli/src/main.ts';
import { VERSION } from '../../spec/version.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-deploy-test-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A packaged build as the release makes it: Void's wrangler config names placeholders, not real resources. */
const server = path.join(scratch, 'server');
fs.mkdirSync(path.join(server, 'ssr'), { recursive: true });
fs.writeFileSync(
  path.join(server, 'ssr', 'wrangler.json'),
  JSON.stringify({
    name: 'tasklog',
    account_id: 'account-of-the-builder',
    main: 'index.js',
    compatibility_date: '2026-03-27',
    compatibility_flags: ['nodejs_compat'],
    rules: [{ type: 'ESModule', globs: ['**/*.js'] }],
    vars: { WORKERS_AI_MODEL: '@cf/example/model' },
    triggers: { crons: ['0 * * * *'] },
    assets: { binding: 'ASSETS', directory: '../client', not_found_handling: 'single-page-application' },
    d1_databases: [{ binding: 'DB', database_name: 'default', database_id: 'local' }],
    r2_buckets: [{ binding: 'STORAGE', bucket_name: 'default' }],
    ai: { binding: 'AI' },
    no_bundle: true,
  })
);

const OK: Ran = { status: 0, stdout: '', stderr: '' };
const FAILED: Ran = { status: 1, stdout: '', stderr: '' };
const NO_WORKER: Ran = {
  status: 1,
  stdout: '',
  stderr: '✘ [ERROR] A request to the Cloudflare API failed.\n\n  This Worker does not exist on your account. [code: 10007]',
};
const STATUS: Ran = { ...OK, stdout: JSON.stringify({ id: 'deployment-1', versions: [{ version_id: 'version-1', percentage: 100 }] }) };

/** What a Worker deployed by Void binds, with a secret and two variables set on it afterwards. */
const TASKLOG_BINDINGS = [
  { name: 'AI', type: 'ai' },
  { name: 'ASSETS', type: 'assets' },
  { name: 'DB', type: 'd1', database_id: 'db-in-use' },
  { name: 'STORAGE', type: 'r2_bucket', bucket_name: 'bucket-in-use' },
  { name: 'GITHUB_TOKEN', type: 'secret_text' },
  { name: 'APP_URL', type: 'plain_text', text: 'https://tasklog.example.com' },
  { name: 'LIMITS', type: 'json', json: { issues: 100 } },
  { name: 'WORKERS_AI_MODEL', type: 'plain_text', text: '@cf/example/older-model' },
  { name: '__VOID_VERSION_METADATA', type: 'version_metadata' },
];

/** What this command tags the version of a first deploy with. */
const TAG = 'tasklog-cli';
const view = (bindings: unknown[], tag?: string): Ran => ({
  ...OK,
  stdout: JSON.stringify({
    id: 'version-1',
    annotations: { 'workers/triggered_by': 'upload', 'workers/tag': tag },
    resources: { bindings },
  }),
});

interface Call {
  /** The wrangler arguments, without the config path. */
  command: string;
  /** The config wrangler was pointed at, read while the command still had it on disk. */
  config: Record<string, unknown>;
  /** The folder wrangler ran in. */
  dir: string;
  /** Whether the output was kept from the person, as it is for a lookup. */
  captured: boolean;
}

interface Deploy {
  code: number;
  out: string;
  err: string;
  calls: Call[];
  asked: string[];
}

/** What wrangler writes to its report file after each command that changes the Worker. */
const REPORTS: Record<string, unknown> = {
  'deploy --tag tasklog-cli': { type: 'deploy', targets: ['https://tasklog.example.workers.dev', 'schedule: 0 * * * *'] },
  'versions upload': { type: 'version-upload', version_id: 'version-2' },
};

interface Options {
  /** What wrangler answers, by the command it was given. A list answers one call after another. Unlisted commands succeed. */
  wrangler?: Record<string, Ran | Ran[]>;
  /** What wrangler writes to its report file, by command, in place of REPORTS. A list is written entry by entry. */
  reports?: Record<string, unknown>;
  interactive?: boolean;
  answer?: string;
  /** The packaged build to deploy, in place of the one above. */
  server?: string;
}

async function deploy(argv: string[], options: Options = {}): Promise<Deploy> {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];
  const asked: string[] = [];
  const refuse = () => {
    throw new Error('A deploy talks to no Tasklog server');
  };
  const io: Io = {
    env: { TASKLOG_SERVER_DIR: options.server ?? server },
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    interactive: options.interactive ?? false,
    readInput: () => Promise.resolve(''),
    async *inputLines() {},
    ask(question) {
      asked.push(question);
      return Promise.resolve(options.answer ?? '');
    },
    connect: refuse,
    fetch: refuse,
    run(program, args, captured, env) {
      assert.equal(program, 'npx');
      assert.deepEqual(args.slice(0, 2), ['--yes', 'wrangler@4.142.0']);
      const rest = args.slice(2);
      const at = rest.indexOf('--config');
      const dir = path.dirname(rest[at + 1] ?? '');
      // An argument with a space in it is quoted, so SQL that was split into words reads as another command.
      const command = rest
        .slice(0, at)
        .map((arg) => (arg.includes(' ') ? JSON.stringify(arg) : arg))
        .join(' ');
      // Left to itself, wrangler takes its account and its target from the folder it runs in and from these variables.
      assert.deepEqual(rest.slice(at), ['--config', path.join(dir, 'wrangler.json'), '--cwd', dir], `${command} is not kept to its folder`);
      const config = JSON.parse(fs.readFileSync(rest[at + 1], 'utf8')) as Record<string, unknown>;
      assert.deepEqual(
        env,
        { CLOUDFLARE_ENV: '', WRANGLER_CI_OVERRIDE_NAME: config.name, WRANGLER_OUTPUT_FILE_PATH: path.join(dir, 'report.ndjson') },
        `${command} is not kept to its Worker`
      );
      calls.push({ command, config, dir, captured });
      const answers = [options.wrangler?.[command] ?? OK].flat();
      const ran = answers[Math.min(calls.filter((call) => call.command === command).length, answers.length) - 1];
      const report = (options.reports ?? REPORTS)[command];
      if (ran.status === 0 && report !== undefined) {
        const entries = [{ type: 'wrangler-session' }, ...[report].flat()];
        fs.appendFileSync(env.WRANGLER_OUTPUT_FILE_PATH, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
      }
      return ran;
    },
  };
  const code = await main(['deploy', ...argv], io);
  return { code, out: out.join('\n'), err: err.join('\n'), calls, asked };
}

const STATUS_COMMAND = 'deployments status --name tasklog --json';
const VIEW_COMMAND = 'versions view version-1 --name tasklog --json';
/** The question that tells a Tasklog install from a first deploy that stopped after its upload, and from another app. */
const TABLES_COMMAND = `d1 execute DB --remote --json --command "SELECT name FROM sqlite_master WHERE type = 'table'"`;
const tables = (...names: unknown[]): Ran => ({
  ...OK,
  stdout: JSON.stringify([{ results: names.map((name) => ({ name })), success: true }]),
});
/** What D1 lists for a database nothing was written to. */
const EMPTY = tables('_cf_KV');
/** The tables that mark a database as Tasklog's. */
const SCHEMA = ['issues', 'space_settings', 'wiki_revisions'];
const MIGRATED = tables('_cf_KV', 'd1_migrations', 'sqlite_sequence', 'projects', ...SCHEMA);
const DEPLOY = 'deploy --tag tasklog-cli';
const MIGRATE = 'd1 migrations apply DB --remote';
const UPLOAD = 'versions upload';
const SWITCH = 'versions deploy version-2@100% --yes';
const existing = (bindings: unknown[] = TASKLOG_BINDINGS) => ({
  [STATUS_COMMAND]: STATUS,
  [VIEW_COMMAND]: view(bindings),
  [TABLES_COMMAND]: MIGRATED,
});
/** A Worker this command uploaded, whose database it has not migrated yet. */
const stopped = (found: Ran = EMPTY) => ({ ...existing(), [VIEW_COMMAND]: view(TASKLOG_BINDINGS, TAG), [TABLES_COMMAND]: found });

describe('tasklog deploy', () => {
  it('creates a new install: uploads first so wrangler makes the database, then migrates it', async () => {
    const run = await deploy(['--yes'], { wrangler: { [STATUS_COMMAND]: NO_WORKER } });

    assert.equal(run.code, 0);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, DEPLOY, MIGRATE]
    );
    assert.deepEqual(
      run.calls.map((call) => call.captured),
      [true, false, false]
    );
    const config = run.calls[1].config;
    assert.deepEqual(run.calls[0].config, config);
    assert.equal(config.name, 'tasklog');
    assert.equal(config.main, path.join(server, 'ssr', 'index.js'));
    assert.deepEqual(config.assets, {
      binding: 'ASSETS',
      directory: path.join(server, 'client'),
      not_found_handling: 'single-page-application',
    });
    assert.deepEqual(config.d1_databases, [{ binding: 'DB', migrations_dir: path.join(server, 'migrations') }]);
    assert.deepEqual(config.r2_buckets, [{ binding: 'STORAGE' }]);
    assert.equal(config.keep_vars, true);
    assert.equal('account_id' in config, false);
    // The rest of what Void built the Worker with goes through as it is.
    const { name: _name, main: _main, assets: _assets, d1_databases: _d1, r2_buckets: _r2, keep_vars: _keep, ...rest } = config;
    assert.deepEqual(rest, {
      compatibility_date: '2026-03-27',
      compatibility_flags: ['nodejs_compat'],
      rules: [{ type: 'ESModule', globs: ['**/*.js'] }],
      vars: { WORKERS_AI_MODEL: '@cf/example/model' },
      triggers: { crons: ['0 * * * *'] },
      ai: { binding: 'AI' },
      no_bundle: true,
    });
    assert.equal(
      run.out,
      `Tasklog ${VERSION} をデプロイしました。最初に登録した人が管理者になります。すぐに https://tasklog.example.workers.dev を開いて、管理者を登録してください。`
    );
  });

  it('updates an install on the database and bucket it already uses, migrating before the upload', async () => {
    const run = await deploy(['--yes'], { wrangler: existing(), interactive: true });

    assert.equal(run.code, 0);
    assert.deepEqual(run.asked, []);
    // No `wrangler deploy` here: it would turn workers.dev back on for an install that turned it off.
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, MIGRATE, UPLOAD, SWITCH]
    );
    assert.deepEqual(
      run.calls.map((call) => call.captured),
      [true, true, true, false, false, false]
    );
    // The lookups run before the database and the bucket are known.
    for (const call of run.calls.slice(0, 2)) {
      assert.deepEqual(call.config.d1_databases, [{ binding: 'DB', migrations_dir: path.join(server, 'migrations') }]);
      assert.deepEqual(call.config.r2_buckets, [{ binding: 'STORAGE' }]);
    }
    for (const call of run.calls.slice(2)) {
      assert.deepEqual(call.config.d1_databases, [
        { binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: 'db-in-use' },
      ]);
      assert.deepEqual(call.config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
    }
    for (const call of run.calls) {
      assert.equal(call.config.name, 'tasklog');
      assert.equal(call.config.keep_vars, true);
      assert.equal('account_id' in call.config, false);
    }
    assert.equal(run.out, `Tasklog ${VERSION} に更新しました。`);
  });

  it('keeps a bucket in the jurisdiction it was made in', async () => {
    const bindings = TASKLOG_BINDINGS.map((binding) => (binding.name === 'STORAGE' ? { ...binding, jurisdiction: 'eu' } : binding));
    const run = await deploy(['--yes'], { wrangler: existing(bindings) });

    assert.equal(run.code, 0);
    assert.deepEqual(run.calls.at(-1)!.config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use', jurisdiction: 'eu' }]);
  });

  it('finishes a first deploy that stopped after its upload, on the database that upload made', async () => {
    // The first migration makes `d1_migrations` before anything else, so a failed one leaves that table alone.
    for (const found of [EMPTY, tables('_cf_KV', 'd1_migrations', 'sqlite_sequence')]) {
      const run = await deploy(['--yes'], { wrangler: stopped(found) });

      assert.equal(run.code, 0);
      // An update here would leave the Worker without its address and its schedule: only `wrangler deploy` sets them.
      assert.deepEqual(
        run.calls.map((call) => call.command),
        [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, DEPLOY, MIGRATE]
      );
      assert.deepEqual(run.calls[3].config.d1_databases, [
        { binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: 'db-in-use' },
      ]);
      assert.deepEqual(run.calls[3].config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
      assert.match(run.out, /をデプロイしました。最初に登録した人が管理者になります。.*https:\/\/tasklog\.example\.workers\.dev/);
    }
  });

  it('refuses an empty database on a Worker it did not upload: that may be another app', async () => {
    for (const tag of [undefined, 'release-7']) {
      const run = await deploy(['--yes'], { wrangler: { ...stopped(), [VIEW_COMMAND]: view(TASKLOG_BINDINGS, tag) } });

      assert.equal(run.code, 1);
      assert.match(
        run.err,
        /Worker「tasklog」は D1 が空で、このコマンドで作ったか確認できないため中止しました。.*削除して再実行し、.*--name/
      );
      assert.equal(run.calls.at(-1)!.command, TABLES_COMMAND);
    }
  });

  it('points at what wrangler printed when the report names no address', async () => {
    const run = await deploy(['--yes'], {
      wrangler: { [STATUS_COMMAND]: NO_WORKER },
      reports: { [DEPLOY]: { type: 'deploy', targets: ['schedule: 0 * * * *'] } },
    });

    assert.equal(run.code, 0);
    assert.match(run.out, /すぐに上の URL を開いて/);
  });

  it('refuses a database that holds the tables of another app, even one it uploaded the Worker of', async () => {
    const others = [
      ['posts'],
      ['d1_migrations', 'posts'],
      ['d1_migrations_old'],
      ['app_cf_cache'],
      ['my_sqlite_log'],
      ['my_d1_migrations'],
      // One table of the name is not Tasklog's schema, and its migrations would add the rest to that app's data.
      ['issues'],
      SCHEMA.slice(1),
    ];
    for (const found of others) {
      const run = await deploy(['--yes'], { wrangler: stopped(tables('_cf_KV', ...found)) });

      assert.equal(run.code, 1);
      assert.match(
        run.err,
        /Worker「tasklog」の D1 は別のアプリのもののため中止しました。.*README の「Cloudflare Workers へのデプロイ」を見て bun run deploy/
      );
      assert.equal(run.calls.at(-1)!.command, TABLES_COMMAND);
    }
  });

  it('updates a Tasklog database that also holds tables of its owner', async () => {
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [TABLES_COMMAND]: tables(...SCHEMA, 'reports') } });

    assert.equal(run.code, 0);
    assert.equal(run.calls.at(-1)!.command, SWITCH);
  });

  it('stops when it cannot read the tables of the database', async () => {
    const answers = [
      '[]',
      '[{"success":true,"results":{}}]',
      '[{"success":true,"results":[{"name":"issues"},{}]}]',
      '[{"success":true,"results":[{"name":""}]}]',
      // A query that failed lists no tables, which is not the same as a database without any.
      '[{"success":false,"results":[]}]',
      '[{"results":[]}]',
    ];
    for (const answer of answers) {
      const run = await deploy(['--yes'], { wrangler: { ...stopped(), [TABLES_COMMAND]: { ...OK, stdout: answer } } });

      assert.equal(run.code, 1);
      assert.match(run.err, /データベースの状態を読み取れませんでした/);
      assert.equal(run.calls.at(-1)!.command, TABLES_COMMAND);
    }
  });

  it('deploys to the Worker named with --name, new or not', async () => {
    const fresh = await deploy(['--name', 'team-tasklog', '--yes'], {
      wrangler: { 'deployments status --name team-tasklog --json': NO_WORKER },
    });
    assert.equal(fresh.code, 0);
    assert.deepEqual(
      fresh.calls.map((call) => call.config.name),
      ['team-tasklog', 'team-tasklog', 'team-tasklog']
    );

    const updated = await deploy(['--name', 'team-tasklog'], {
      wrangler: {
        'deployments status --name team-tasklog --json': STATUS,
        'versions view version-1 --name team-tasklog --json': view(TASKLOG_BINDINGS),
        [TABLES_COMMAND]: MIGRATED,
      },
      interactive: true,
      answer: 'y',
    });
    assert.equal(updated.code, 0);
    assert.deepEqual(updated.asked, [`Worker「team-tasklog」を Tasklog ${VERSION} に更新します。実行しますか？ [y/N] `]);
    assert.equal(updated.calls.at(-1)!.command, SWITCH);
  });

  it('refuses a name Cloudflare would not take, before running wrangler', async () => {
    for (const name of ['Team_Tasklog', 'tasklog-', '-tasklog', 'a'.repeat(64)]) {
      const run = await deploy([`--name=${name}`, '--yes']);

      assert.equal(run.code, 2);
      assert.match(run.err, /--name は英小文字・数字・ハイフンで 63 文字以内、先頭と末尾は英小文字か数字にしてください/);
      assert.equal(run.calls.length, 0);
    }
    for (const name of ['a', 'a'.repeat(63)]) {
      const lookups = {
        [`deployments status --name ${name} --json`]: STATUS,
        [`versions view version-1 --name ${name} --json`]: view(TASKLOG_BINDINGS),
        [TABLES_COMMAND]: MIGRATED,
      };
      assert.equal((await deploy(['--name', name, '--yes'], { wrangler: lookups })).code, 0);
    }
  });

  it('refuses a new name too long for the bucket wrangler would make, before it makes the database', async () => {
    const longest = 'a'.repeat(55);
    const status = (name: string) => `deployments status --name ${name} --json`;
    const fits = await deploy(['--name', longest, '--yes'], { wrangler: { [status(longest)]: NO_WORKER } });
    assert.equal(fits.code, 0);

    const long = `${longest}a`;
    const run = await deploy(['--name', long, '--yes'], { wrangler: { [status(long)]: NO_WORKER } });
    assert.equal(run.code, 1);
    assert.match(run.err, new RegExp(`Worker「${long}」の名前が長すぎます（新しく作るときは 55 文字まで）`));
    assert.equal(run.calls.length, 1);

    // A Worker that exists already has its bucket.
    const updated = await deploy(['--name', long, '--yes'], {
      wrangler: {
        [status(long)]: STATUS,
        [`versions view version-1 --name ${long} --json`]: view(TASKLOG_BINDINGS),
        [TABLES_COMMAND]: MIGRATED,
      },
    });
    assert.equal(updated.code, 0);
  });

  it('takes no arguments but its options', async () => {
    const run = await deploy(['production', '--yes']);

    assert.equal(run.code, 2);
    assert.match(run.err, /引数が多すぎます: production/);
    assert.equal(run.calls.length, 0);
  });

  it('refuses a Worker with a binding the update would remove, and names it', async () => {
    const run = await deploy(['--yes'], { wrangler: existing([...TASKLOG_BINDINGS, { name: 'EMAIL', type: 'send_email' }]) });

    assert.equal(run.code, 1);
    assert.match(
      run.err,
      /バインディング EMAIL が外れるため中止しました。README の「Cloudflare Workers へのデプロイ」を見て bun run deploy/
    );
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND]
    );
  });

  it('refuses a Worker that binds one of the names Tasklog uses to another kind of thing', async () => {
    const swapped = [
      { name: 'AI', type: 'kv_namespace' },
      { name: 'ASSETS', type: 'ai' },
      { name: '__VOID_VERSION_METADATA', type: 'kv_namespace' },
      // A secret or a variable is kept only under a name the deploy does not bind itself.
      { name: 'AI', type: 'secret_text' },
      { name: 'ASSETS', type: 'plain_text' },
      { name: 'AI', type: 'json' },
      { name: 'WORKERS_AI_MODEL', type: 'secret_text' },
      { name: 'WORKERS_AI_MODEL', type: 'json' },
    ];
    for (const binding of swapped) {
      const kept = TASKLOG_BINDINGS.filter(({ name }) => name !== binding.name);
      const run = await deploy(['--yes'], { wrangler: existing([...kept, binding]) });

      assert.equal(run.code, 1);
      assert.match(run.err, new RegExp(`バインディング ${binding.name} が外れるため`));
      assert.equal(run.calls.length, 2);
    }
  });

  it('goes by what it sends, not by what the build names', async () => {
    const wider = path.join(scratch, 'wider');
    fs.cpSync(server, wider, { recursive: true });
    const config = path.join(wider, 'ssr', 'wrangler.json');
    const shipped = JSON.parse(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
    const extra = {
      vectorize: [{ binding: 'INDEX', index_name: 'default' }],
      // A variable that is not text reaches Cloudflare as `json`, like the one the Worker has.
      vars: { LIMITS: { issues: 50 } },
      d1_databases: [{ binding: 'DB' }, { binding: 'ANALYTICS', database_id: 'analytics' }],
    };
    fs.writeFileSync(config, JSON.stringify({ ...shipped, ...extra }));

    // A kind it has no type for is matched by its name.
    const index = { name: 'INDEX', type: 'vectorize' };
    const kept = await deploy(['--yes'], { server: wider, wrangler: existing([...TASKLOG_BINDINGS, index]) });
    assert.equal(kept.code, 0);

    // It sends one database, so a second one in the build would not reach the Worker.
    const second = { name: 'ANALYTICS', type: 'd1', database_id: 'analytics' };
    const lost = await deploy(['--yes'], { server: wider, wrangler: existing([...TASKLOG_BINDINGS, second]) });
    assert.equal(lost.code, 1);
    assert.match(lost.err, /バインディング ANALYTICS が外れるため/);
  });

  it('refuses a Worker of the same name that is not Tasklog: it needs both the D1 database and the R2 bucket', async () => {
    const database = { name: 'DB', type: 'd1', database_id: 'db-in-use' };
    const bucket = { name: 'STORAGE', type: 'r2_bucket', bucket_name: 'bucket-in-use' };
    const others = [
      [{ name: 'KV', type: 'kv_namespace' }],
      [database],
      [bucket],
      [{ ...database, type: 'hyperdrive' }, bucket],
      [database, { ...bucket, type: 'kv_namespace' }],
    ];
    for (const bindings of others) {
      const run = await deploy(['-y'], { wrangler: existing(bindings) });

      assert.equal(run.code, 1);
      assert.match(run.err, /Worker「tasklog」は Tasklog のものではないようです/);
      assert.equal(run.calls.length, 2);
    }
  });

  it('stops at a binding it cannot read, since the update could be about to remove it', async () => {
    const run = await deploy(['--yes'], { wrangler: existing([...TASKLOG_BINDINGS, { type: 'send_email' }]) });

    assert.equal(run.code, 1);
    assert.match(run.err, /Worker「tasklog」の設定を読み取れませんでした/);
    assert.equal(run.calls.length, 2);
  });

  it('refuses a Worker that splits its traffic between versions, which may not share a database', async () => {
    const split = { id: 'deployment-1', versions: [{ version_id: 'version-1' }, { version_id: 'version-0' }] };
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [STATUS_COMMAND]: { ...OK, stdout: JSON.stringify(split) } } });

    assert.equal(run.code, 1);
    assert.match(run.err, /稼働中の版を 1 つに決められません/);
    assert.equal(run.calls.length, 1);
  });

  it('stops when it cannot tell whether the Worker exists, showing what wrangler said', async () => {
    const run = await deploy(['--yes'], {
      wrangler: { [STATUS_COMMAND]: { status: 1, stdout: '', stderr: 'You are not authenticated. Please run `wrangler login`.' } },
    });

    assert.equal(run.code, 1);
    assert.match(run.err, /You are not authenticated/);
    assert.equal(run.calls.length, 1);
  });

  it('stops at the step wrangler fails, so a failed migration is never followed by the upload', async () => {
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATE]: FAILED } });

    assert.equal(run.code, 1);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, MIGRATE]
    );
    assert.match(run.err, /デプロイを中止しました/);
  });

  it('says what a failed first deploy may have left behind, since a rerun cannot make the database twice', async () => {
    const fresh = await deploy(['--name', 'team', '--yes'], {
      wrangler: { 'deployments status --name team --json': NO_WORKER, [DEPLOY]: FAILED },
    });
    assert.equal(fresh.code, 1);
    assert.match(fresh.err, /デプロイを中止しました。.*D1「team-db」や R2「team-storage」ができていれば削除して再実行するか、--name/);
    assert.equal(fresh.calls.at(-1)!.command, DEPLOY);

    // A Worker that exists uses its database: nothing there is left over.
    const again = await deploy(['--yes'], { wrangler: { ...stopped(), [DEPLOY]: FAILED } });
    assert.equal(again.code, 1);
    assert.equal(again.err, 'エラー: デプロイを中止しました。上の wrangler のエラーを確認して、もう一度実行してください');
  });

  it('sends traffic to the version wrangler reported last', async () => {
    const uploads = [
      { type: 'version-upload', version_id: 'version-1' },
      { type: 'version-upload', version_id: 'version-2' },
    ];
    const run = await deploy(['--yes'], { wrangler: existing(), reports: { [UPLOAD]: uploads } });

    assert.equal(run.code, 0);
    assert.equal(run.calls.at(-1)!.command, SWITCH);
  });

  it('sends no traffic to a version it cannot identify', async () => {
    const run = await deploy(['--yes'], { wrangler: existing(), reports: {} });

    assert.equal(run.code, 1);
    assert.equal(run.calls.at(-1)!.command, UPLOAD);
    assert.match(run.err, /アップロードした版を読み取れませんでした/);
  });

  it('asks before deploying at a terminal, and deploys nothing on any answer but yes', async () => {
    const declined = await deploy([], { wrangler: existing(), interactive: true, answer: 'n' });
    assert.equal(declined.code, 1);
    assert.equal(declined.err, '中止しました');
    assert.equal(declined.calls.length, 3);
    assert.deepEqual(declined.asked, [`Worker「tasklog」を Tasklog ${VERSION} に更新します。実行しますか？ [y/N] `]);

    const nearly = await deploy([], { wrangler: existing(), interactive: true, answer: 'yep' });
    assert.equal(nearly.calls.length, 3);

    for (const answer of ['y', ' YES ']) {
      const agreed = await deploy([], { wrangler: existing(), interactive: true, answer });
      assert.equal(agreed.code, 0);
      // It looks again once the person agrees, since the question can wait for minutes.
      assert.deepEqual(
        agreed.calls.map((call) => call.command),
        [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, MIGRATE, UPLOAD, SWITCH]
      );
      // Looking again starts without the ids. The steps that follow must have them back.
      for (const call of agreed.calls.slice(-3)) {
        assert.deepEqual(call.config.d1_databases, [
          { binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: 'db-in-use' },
        ]);
        assert.deepEqual(call.config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
      }
    }
  });

  it('deploys nothing when the Worker changed while the question waited', async () => {
    const moved = TASKLOG_BINDINGS.map((binding) => (binding.name === 'DB' ? { ...binding, database_id: 'db-of-another' } : binding));
    const rebucketed = TASKLOG_BINDINGS.map((binding) => (binding.name === 'STORAGE' ? { ...binding, bucket_name: 'other' } : binding));
    const relocated = TASKLOG_BINDINGS.map((binding) => (binding.name === 'STORAGE' ? { ...binding, jurisdiction: 'eu' } : binding));
    const changes: Record<string, Ran | Ran[]>[] = [
      { ...existing(), [VIEW_COMMAND]: [view(TASKLOG_BINDINGS), view(moved)] },
      { ...existing(), [VIEW_COMMAND]: [view(TASKLOG_BINDINGS), view(rebucketed)] },
      { ...existing(), [VIEW_COMMAND]: [view(TASKLOG_BINDINGS), view(relocated)] },
      { ...existing(), [STATUS_COMMAND]: [STATUS, NO_WORKER] },
      { ...existing(), [STATUS_COMMAND]: [NO_WORKER, STATUS] },
      { ...stopped(), [TABLES_COMMAND]: [EMPTY, MIGRATED] },
      // Someone else's deploy landed meanwhile, on the same database and bucket.
      {
        ...existing(),
        [STATUS_COMMAND]: [STATUS, { ...OK, stdout: JSON.stringify({ versions: [{ version_id: 'version-9', percentage: 100 }] }) }],
        'versions view version-9 --name tasklog --json': view(TASKLOG_BINDINGS),
      },
    ];
    for (const wrangler of changes) {
      const run = await deploy([], { wrangler, interactive: true, answer: 'y' });

      assert.equal(run.code, 1);
      assert.match(run.err, /確認中に Worker の状態が変わったため中止しました。もう一度実行してください/);
      assert.equal(run.asked.length, 1);
      assert.deepEqual(
        run.calls.filter((call) => !call.captured),
        []
      );
    }
  });

  it('says which of the three deploys it is about to run', async () => {
    const fresh = await deploy([], { wrangler: { [STATUS_COMMAND]: NO_WORKER }, interactive: true });
    assert.deepEqual(fresh.asked, [`Worker「tasklog」と D1・R2 を新しく作り、Tasklog ${VERSION} をデプロイします。実行しますか？ [y/N] `]);

    const again = await deploy([], { wrangler: stopped(), interactive: true });
    assert.deepEqual(again.asked, [
      `Worker「tasklog」は初回デプロイ途中です。Tasklog ${VERSION} のデプロイと workers.dev・cron の設定をやり直します。実行しますか？ [y/N] `,
    ]);
  });

  it('needs --yes away from a terminal', async () => {
    const run = await deploy([], { wrangler: existing() });

    assert.equal(run.code, 2);
    assert.match(run.err, /--yes を付けてください/);
    assert.equal(run.calls.length, 0);
  });

  it('leaves no config behind, whether it deploys, stops or is turned down', async () => {
    const runs = [
      await deploy(['--yes'], { wrangler: existing() }),
      await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATE]: FAILED } }),
      await deploy([], { wrangler: existing(), interactive: true, answer: 'n' }),
    ];

    for (const run of runs) {
      assert.match(run.calls[0].dir, /tasklog-deploy-/);
      assert.equal(fs.existsSync(run.calls[0].dir), false);
    }
  });

  it('prints its help without running wrangler', async () => {
    const run = await deploy(['--help']);

    assert.equal(run.code, 0);
    assert.match(run.out, /tasklog deploy \[--name <Worker 名>\] \[--yes\]/);
    assert.equal(run.calls.length, 0);
  });

  it('gives wrangler whole paths, since wrangler reads them from the folder of its config', async () => {
    const run = await deploy(['--yes'], { server: path.relative(process.cwd(), server), wrangler: existing() });

    assert.equal(run.code, 0);
    assert.equal(run.calls[0].config.main, path.join(server, 'ssr', 'index.js'));
  });

  it('refuses a packaged build whose config it cannot read', async () => {
    const broken = path.join(scratch, 'broken');
    fs.mkdirSync(path.join(broken, 'ssr'), { recursive: true });
    fs.writeFileSync(path.join(broken, 'ssr', 'wrangler.json'), '{ "name": "tasklog"');
    const run = await deploy(['--yes'], { server: broken });

    assert.equal(run.code, 2);
    assert.match(run.err, /wrangler\.json を読み取れません/);
    assert.equal(run.calls.length, 0);
  });

  it('says where to get the build when the CLI was not installed from npm', async () => {
    const out: string[] = [];
    const io = { env: {}, err: (text: string) => void out.push(text), out: () => {}, interactive: false } as unknown as Io;

    assert.equal(await main(['deploy', '--yes'], io), 2);
    assert.match(out.join('\n'), /npx tasklog-cli@latest deploy/);
  });
});
