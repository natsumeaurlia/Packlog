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
    triggers: { crons: ['0 * * * *'] },
    assets: { binding: 'ASSETS', directory: '../client', not_found_handling: 'single-page-application' },
    d1_databases: [{ binding: 'DB', database_name: 'default', database_id: 'local' }],
    r2_buckets: [{ binding: 'STORAGE', bucket_name: 'default' }],
    ai: { binding: 'AI' },
    no_bundle: true,
  })
);

const OK: Ran = { status: 0, stdout: '', stderr: '' };
const NO_WORKER: Ran = {
  status: 1,
  stdout: '',
  stderr: '✘ [ERROR] A request to the Cloudflare API failed.\n\n  This Worker does not exist on your account. [code: 10007]',
};
const STATUS: Ran = { ...OK, stdout: JSON.stringify({ id: 'deployment-1', versions: [{ version_id: 'version-1', percentage: 100 }] }) };

/** What a Worker deployed by Void binds, with a secret and a variable set on it afterwards. */
const TASKLOG_BINDINGS = [
  { name: 'AI', type: 'ai' },
  { name: 'ASSETS', type: 'assets' },
  { name: 'DB', type: 'd1', database_id: 'db-in-use' },
  { name: 'STORAGE', type: 'r2_bucket', bucket_name: 'bucket-in-use' },
  { name: 'GITHUB_TOKEN', type: 'secret_text' },
  { name: 'APP_URL', type: 'plain_text', text: 'https://tasklog.example.com' },
  { name: '__VOID_VERSION_METADATA', type: 'version_metadata' },
];

const view = (bindings: unknown[]): Ran => ({ ...OK, stdout: JSON.stringify({ id: 'version-1', resources: { bindings } }) });

interface Call {
  /** The wrangler arguments, without the config path. */
  command: string;
  /** The config wrangler was pointed at, read while the command still had it on disk. */
  config?: Record<string, unknown>;
}

interface Deploy {
  code: number;
  out: string;
  err: string;
  calls: Call[];
}

/** What wrangler writes to its report file after each command that changes the Worker. */
const REPORTS: Record<string, unknown> = {
  deploy: { type: 'deploy', targets: ['https://tasklog.example.workers.dev', 'schedule: 0 * * * *'] },
  'versions upload': { type: 'version-upload', version_id: 'version-2' },
};

interface Options {
  /** What wrangler answers, by the command it was given. Unlisted commands succeed. */
  wrangler?: Record<string, Ran>;
  /** What wrangler writes to its report file, by command, in place of REPORTS. */
  reports?: Record<string, unknown>;
  interactive?: boolean;
  answer?: string;
}

async function deploy(argv: string[], options: Options = {}): Promise<Deploy> {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];
  const refuse = () => {
    throw new Error('A deploy talks to no Tasklog server');
  };
  const io: Io = {
    env: { TASKLOG_SERVER_DIR: server },
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    interactive: options.interactive ?? false,
    readInput: () => Promise.resolve(''),
    async *inputLines() {},
    ask: () => Promise.resolve(options.answer ?? ''),
    connect: refuse,
    fetch: refuse,
    run(program, args, _capture, env) {
      assert.equal(program, 'npx');
      assert.deepEqual(args.slice(0, 2), ['--yes', 'wrangler@4.142.0']);
      const rest = args.slice(2);
      const at = rest.indexOf('--config');
      const command = (at < 0 ? rest : rest.slice(0, at)).join(' ');
      const config = at < 0 ? undefined : (JSON.parse(fs.readFileSync(rest[at + 1], 'utf8')) as Record<string, unknown>);
      calls.push({ command, config });
      const ran = options.wrangler?.[command] ?? OK;
      const report = (options.reports ?? REPORTS)[command];
      if (ran.status === 0 && report !== undefined) {
        assert.ok(env?.WRANGLER_OUTPUT_FILE_PATH, `${command} runs without a report file`);
        fs.appendFileSync(env.WRANGLER_OUTPUT_FILE_PATH, `${JSON.stringify({ type: 'wrangler-session' })}\n${JSON.stringify(report)}\n`);
      }
      return ran;
    },
  };
  const code = await main(['deploy', ...argv], io);
  return { code, out: out.join('\n'), err: err.join('\n'), calls };
}

const STATUS_COMMAND = 'deployments status --name tasklog --json';
const VIEW_COMMAND = 'versions view version-1 --name tasklog --json';
/** The question that tells an install whose first deploy finished from one that stopped after its upload. */
const MIGRATED_COMMAND =
  "d1 execute DB --remote --json --command SELECT COUNT(*) AS migrated FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'";
const migrated = (count: number): Ran => ({ ...OK, stdout: JSON.stringify([{ results: [{ migrated: count }], success: true }]) });
const MIGRATE = 'd1 migrations apply DB --remote';
const UPLOAD = 'versions upload';
const SWITCH = 'versions deploy version-2@100% --yes';
const existing = (bindings: unknown[] = TASKLOG_BINDINGS) => ({
  [STATUS_COMMAND]: STATUS,
  [VIEW_COMMAND]: view(bindings),
  [MIGRATED_COMMAND]: migrated(1),
});

describe('tasklog deploy', () => {
  it('creates a new install: uploads first so wrangler makes the database, then migrates it', async () => {
    const run = await deploy(['--yes'], { wrangler: { [STATUS_COMMAND]: NO_WORKER } });

    assert.equal(run.code, 0);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, 'deploy', MIGRATE]
    );
    const config = run.calls[1].config!;
    assert.equal(config.name, 'tasklog');
    assert.equal(config.main, path.join(server, 'ssr', 'index.js'));
    assert.deepEqual(config.assets, {
      binding: 'ASSETS',
      directory: path.join(server, 'client'),
      not_found_handling: 'single-page-application',
    });
    assert.deepEqual(config.d1_databases, [{ binding: 'DB', migrations_dir: path.join(server, 'migrations') }]);
    assert.deepEqual(config.r2_buckets, [{ binding: 'STORAGE' }]);
    assert.deepEqual(config.triggers, { crons: ['0 * * * *'] });
    assert.equal(config.keep_vars, true);
    assert.equal('account_id' in config, false);
    assert.equal(
      run.out,
      `Tasklog ${VERSION} をデプロイしました。最初に登録した人が管理者になります。すぐに https://tasklog.example.workers.dev を開いて、管理者を登録してください。`
    );
  });

  it('updates an install on the database and bucket it already uses, migrating before the upload', async () => {
    const run = await deploy(['--yes'], { wrangler: existing() });

    assert.equal(run.code, 0);
    // No `wrangler deploy` here: it would turn workers.dev back on for an install that turned it off.
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, MIGRATED_COMMAND, MIGRATE, UPLOAD, SWITCH]
    );
    for (const call of run.calls.slice(2)) {
      assert.deepEqual(call.config!.d1_databases, [
        { binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: 'db-in-use' },
      ]);
      assert.deepEqual(call.config!.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
    }
    assert.equal(run.out, `Tasklog ${VERSION} に更新しました。`);
  });

  it('finishes a first deploy that stopped after its upload, on the database that upload made', async () => {
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATED_COMMAND]: migrated(0) } });

    assert.equal(run.code, 0);
    // An update here would leave the Worker without its address and its schedule: only `wrangler deploy` sets them.
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, MIGRATED_COMMAND, 'deploy', MIGRATE]
    );
    assert.deepEqual(run.calls[3].config!.d1_databases, [
      { binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: 'db-in-use' },
    ]);
    assert.deepEqual(run.calls[3].config!.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
    assert.match(run.out, /をデプロイしました。.*https:\/\/tasklog\.example\.workers\.dev/);
  });

  it('stops when it cannot tell whether the database was migrated', async () => {
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATED_COMMAND]: { ...OK, stdout: '[]' } } });

    assert.equal(run.code, 1);
    assert.match(run.err, /データベースの状態を読み取れませんでした/);
    assert.equal(run.calls.at(-1)!.command, MIGRATED_COMMAND);
  });

  it('deploys to the Worker named with --name', async () => {
    const run = await deploy(['--name', 'team-tasklog', '--yes'], {
      wrangler: { 'deployments status --name team-tasklog --json': NO_WORKER },
    });

    assert.equal(run.code, 0);
    assert.equal(run.calls[1].config!.name, 'team-tasklog');
  });

  it('refuses a Worker with a binding the update would remove, and names it', async () => {
    const run = await deploy(['--yes'], { wrangler: existing([...TASKLOG_BINDINGS, { name: 'EMAIL', type: 'send_email' }]) });

    assert.equal(run.code, 1);
    assert.match(run.err, /外れる設定があります: EMAIL。リポジトリを clone して bun run deploy/);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND]
    );
  });

  it('refuses a Worker of the same name that is not Tasklog', async () => {
    const run = await deploy(['--yes'], { wrangler: existing([{ name: 'KV', type: 'kv_namespace' }]) });

    assert.equal(run.code, 1);
    assert.match(run.err, /Worker「tasklog」は Tasklog のものではないようです/);
    assert.equal(run.calls.length, 2);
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
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATE]: { status: 1, stdout: '', stderr: '' } } });

    assert.equal(run.code, 1);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, MIGRATED_COMMAND, MIGRATE]
    );
    assert.match(run.err, /デプロイを中止しました/);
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

    const agreed = await deploy([], { wrangler: existing(), interactive: true, answer: 'y' });
    assert.equal(agreed.code, 0);
    assert.equal(agreed.calls.length, 6);
  });

  it('needs --yes away from a terminal', async () => {
    const run = await deploy([], { wrangler: existing() });

    assert.equal(run.code, 2);
    assert.match(run.err, /--yes を付けてください/);
    assert.equal(run.calls.length, 2);
  });

  it('leaves no config behind', async () => {
    const before = fs
      .readdirSync(os.tmpdir())
      .filter((entry) => entry.startsWith('tasklog-deploy-') && !entry.startsWith('tasklog-deploy-test-'));
    await deploy(['--yes'], { wrangler: existing() });
    const after = fs
      .readdirSync(os.tmpdir())
      .filter((entry) => entry.startsWith('tasklog-deploy-') && !entry.startsWith('tasklog-deploy-test-'));

    assert.deepEqual(after, before);
  });

  it('says where to get the build when the CLI was not installed from npm', async () => {
    const out: string[] = [];
    const io = { env: {}, err: (text: string) => void out.push(text), out: () => {}, interactive: false } as unknown as Io;

    assert.equal(await main(['deploy', '--yes'], io), 2);
    assert.match(out.join('\n'), /npx tasklog-cli@latest deploy/);
  });
});
