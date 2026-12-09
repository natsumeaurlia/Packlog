import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { UsageError } from '../../spec/client.ts';
import { VERSION } from '../../spec/version.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import type { Io, Ran } from './io.ts';

const HELP = [
  'この CLI に同梱した Tasklog を、自分の Cloudflare アカウントにデプロイします。同じコマンドで新しい版に更新できます。',
  '',
  '使い方:',
  '  tasklog deploy [--name <Worker 名>] [--yes]',
  '',
  'オプション:',
  '  --name <Worker 名>   デプロイ先の Worker（省略時は tasklog）',
  '  -y, --yes            確認せずに実行する',
  '',
  'Cloudflare へのログインは wrangler のものを使います。先に npx wrangler login を実行するか、',
  '環境変数 CLOUDFLARE_API_TOKEN（アカウントが複数あるときは CLOUDFLARE_ACCOUNT_ID も）を設定してください。',
  '',
  '- Worker がなければ、Worker と D1・R2 を新しく作ります。',
  '- Worker があれば、いま使っている D1 と R2 のまま、マイグレーションを適用してから更新します。',
  '  workers.dev・カスタムドメイン・ルートと cron の設定は変えません。',
  '',
  '例:',
  '  npx tasklog-cli@latest deploy',
].join('\n');

/** The wrangler release this command was checked against. */
const WRANGLER = 'wrangler@4.142.0';
/** How wrangler prints Cloudflare's answer for a Worker that does not exist. */
const NO_SUCH_WORKER = '[code: 10007]';
/** Bindings a deploy leaves as they are: secrets stay with the Worker, and `keep_vars` keeps the variables. */
const KEPT_TYPES = ['secret_text', 'plain_text', 'json'];
/** The type Cloudflare reports for each kind of binding in the shipped config. A kind not listed is matched by name alone. */
const BINDING_TYPES: Record<string, string | undefined> = { ai: 'ai', assets: 'assets', d1_databases: 'd1', r2_buckets: 'r2_bucket' };
/** Void adds this binding to check a version before it takes traffic. Tasklog runs without it. */
const VOID_BINDING = { name: '__VOID_VERSION_METADATA', type: 'version_metadata' };
const TABLES = "SELECT name FROM sqlite_master WHERE type = 'table'";
const MIGRATE = ['d1', 'migrations', 'apply', 'DB', '--remote'];

/** A reason to stop that the person can act on, shown without a stack trace. */
class Stop extends Error {}

/**
 * `resume` finishes a first deploy that stopped after its upload. Only the first deploy gives the Worker its address
 * and its schedule, so it runs again: an update would leave them unset.
 */
type Plan = 'install' | 'resume' | 'update';
/** The wrangler config Void built the Worker with. */
type Shipped = Record<string, unknown> & { main: string };

interface Binding {
  name: string;
  type: string;
  database_id?: unknown;
  bucket_name?: unknown;
  jurisdiction?: unknown;
}

interface Resources {
  databaseId: string;
  bucketName: string;
  /** Set on a bucket kept in one jurisdiction. Its name alone would point at another bucket. */
  jurisdiction: unknown;
}

/** One deploy: the config every wrangler command reads, and the file its steps report to. */
interface Job {
  io: Io;
  config: string;
  report: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isBinding = (value: unknown): value is Binding => isText(dig(value, 'name')) && isText(dig(value, 'type'));
const isShipped = (value: unknown): value is Shipped => isRecord(value) && isText(value.main);

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Follows keys and indexes into parsed JSON. Gives undefined where the data ends before the path does. */
function dig(value: unknown, ...keys: (string | number)[]): unknown {
  let found = value;
  for (const key of keys) {
    if (typeof found !== 'object' || found === null) return undefined;
    found = (found as Record<string | number, unknown>)[key];
  }
  return found;
}

function query({ io, config }: Job, ...args: string[]): Ran {
  // Without --config, wrangler takes the account from any config it finds near the working directory.
  return io.run('npx', ['--yes', WRANGLER, ...args, '--config', config], true);
}

function jsonOf(ran: Ran): unknown {
  if (ran.status !== 0) throw new Stop(`${ran.stdout}${ran.stderr}`.trim() || 'wrangler が失敗しました');
  const json = parse(ran.stdout);
  if (json === undefined) throw new Stop(`wrangler の出力を読み取れませんでした: ${ran.stdout.slice(0, 200)}`);
  return json;
}

function step({ io, config, report }: Job, ...args: string[]): void {
  const ran = io.run('npx', ['--yes', WRANGLER, ...args, '--config', config], false, { WRANGLER_OUTPUT_FILE_PATH: report });
  if (ran.status !== 0) throw new Stop('デプロイを中止しました。上の wrangler のエラーを確認して、もう一度実行してください');
}

/** The last thing a step reported under one type. wrangler appends one JSON object per line. */
function reported({ report }: Job, type: string): unknown {
  const lines = existsSync(report) ? readFileSync(report, 'utf8').split('\n') : [];
  return lines.map(parse).findLast((entry) => dig(entry, 'type') === type);
}

/** The bindings of the version that takes traffic, or null when the account has no Worker of that name. */
function fetchBindings(job: Job, name: string): Binding[] | null {
  const status = query(job, 'deployments', 'status', '--name', name, '--json');
  if (status.status !== 0 && `${status.stdout}${status.stderr}`.includes(NO_SUCH_WORKER)) return null;

  const versions = dig(jsonOf(status), 'versions');
  // Versions that share the traffic can use different databases, so there would be no single one to keep.
  const versionId = Array.isArray(versions) && versions.length === 1 ? dig(versions, 0, 'version_id') : undefined;
  if (!isText(versionId)) {
    throw new Stop(`Worker「${name}」の稼働中の版を 1 つに決められません。複数の版にトラフィックを分けているなら、1 つに戻してください`);
  }

  const bindings = dig(jsonOf(query(job, 'versions', 'view', versionId, '--name', name, '--json')), 'resources', 'bindings');
  // Skipping a binding that cannot be read would hide a setting the update removes.
  if (!Array.isArray(bindings) || !bindings.every(isBinding)) throw new Stop(`Worker「${name}」の設定を読み取れませんでした`);
  return bindings;
}

/** Finds the database and bucket to keep. Refuses a Worker that is not Tasklog, and one that would lose a binding. */
function resourcesOf(live: readonly Binding[], shipped: Shipped, name: string): Resources {
  const databaseId = live.find((binding) => binding.name === 'DB' && binding.type === 'd1')?.database_id;
  const storage = live.find((binding) => binding.name === 'STORAGE' && binding.type === 'r2_bucket');
  const bucketName = storage?.bucket_name;
  if (!isText(databaseId) || !isText(bucketName)) {
    throw new Stop(
      `Worker「${name}」は Tasklog のものではないようです（D1 の DB と R2 の STORAGE がありません）。--name で別の名前を指定してください`
    );
  }
  // The shipped config names each binding under `binding`, whether its kind holds one or a list.
  const ours = Object.entries(shipped).flatMap(([kind, entries]) =>
    [entries].flat().map((entry) => ({ name: dig(entry, 'binding'), type: BINDING_TYPES[kind] }))
  );
  // An update keeps a binding only when it binds the same name to the same kind of thing.
  const lost = live
    .filter((binding) => !KEPT_TYPES.includes(binding.type))
    .filter((binding) => ![VOID_BINDING, ...ours].some((our) => our.name === binding.name && (our.type ?? binding.type) === binding.type))
    .map((binding) => binding.name);
  if (lost.length > 0) {
    throw new Stop(
      `Worker「${name}」には、このコマンドで更新すると外れる設定があります: ${lost.join('、')}。リポジトリを clone して bun run deploy で更新してください`
    );
  }
  return { databaseId, bucketName, jurisdiction: storage?.jurisdiction };
}

/**
 * Tells an install from a first deploy that stopped, by the tables of the database. Migrating starts by making
 * `d1_migrations`, and comes after `wrangler deploy` has given the Worker its address and its schedule.
 */
function fetchPlan(job: Job, name: string): Plan {
  const rows = dig(jsonOf(query(job, 'd1', 'execute', 'DB', '--remote', '--json', '--command', TABLES)), 0, 'results');
  const tables = Array.isArray(rows) ? rows.map((row) => dig(row, 'name')) : null;
  if (!tables?.every(isText)) throw new Stop('データベースの状態を読み取れませんでした');
  if (tables.includes('issues')) return 'update';
  // D1 and SQLite keep tables of their own. Any other table was put there by another app.
  if (tables.some((table) => !/^(_cf_|sqlite_|d1_migrations$)/.test(table))) {
    throw new Stop(
      `Worker「${name}」の DB は別アプリのものと判断しました（issues テーブルがありません）。--name で別の名前を使うか、Tasklog ならリポジトリを clone して bun run deploy で更新できます`
    );
  }
  return tables.includes('d1_migrations') ? 'update' : 'resume';
}

/** The wrangler config of this deploy. JSON drops the undefined keys: without ids, wrangler creates the database and the bucket. */
function configFor(server: string, shipped: Shipped, name: string, resources: Resources | null): unknown {
  return {
    ...shipped,
    name,
    // A build made beside Void's lock file names the account of whoever built it.
    account_id: undefined,
    main: path.join(server, 'ssr', shipped.main),
    assets: { ...(isRecord(shipped.assets) ? shipped.assets : {}), directory: path.join(server, 'client') },
    d1_databases: [{ binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: resources?.databaseId }],
    r2_buckets: [{ binding: 'STORAGE', bucket_name: resources?.bucketName, jurisdiction: resources?.jurisdiction }],
    keep_vars: true,
  };
}

async function confirmed(io: Io, plan: Plan, name: string): Promise<boolean> {
  const what = {
    install: `Worker「${name}」と D1・R2 を新しく作り、Tasklog ${VERSION} をデプロイします`,
    resume: `Worker「${name}」は最初のデプロイが終わっていません。Tasklog ${VERSION} のデプロイをやり直します`,
    update: `Worker「${name}」を Tasklog ${VERSION} に更新します`,
  }[plan];
  return /^y(es)?$/i.test((await io.ask(`${what}。実行しますか？ [y/N] `)).trim());
}

function install(job: Job): string {
  // A new install has no database until the first upload.
  step(job, 'deploy');
  step(job, ...MIGRATE);
  // wrangler prints the address hundreds of lines above, before the migrations.
  const targets = dig(reported(job, 'deploy'), 'targets');
  const url = Array.isArray(targets)
    ? targets.find((target): target is string => isText(target) && target.startsWith('https://'))
    : undefined;
  return `Tasklog ${VERSION} をデプロイしました。最初に登録した人が管理者になります。すぐに${url ? ` ${url} ` : '上の URL '}を開いて、管理者を登録してください。`;
}

function update(job: Job): string {
  // An update migrates first, so the new code never meets the old schema.
  step(job, ...MIGRATE);
  // `wrangler deploy` also resets how the Worker is reached: it turns workers.dev back on for someone who turned it
  // off. Uploading a version and sending traffic to it leaves workers.dev, custom domains, routes and cron alone.
  step(job, 'versions', 'upload');
  const versionId = dig(reported(job, 'version-upload'), 'version_id');
  if (!isText(versionId)) throw new Stop('アップロードした版を読み取れませんでした。もう一度実行してください');
  step(job, 'versions', 'deploy', `${versionId}@100%`, '--yes');
  return `Tasklog ${VERSION} に更新しました。`;
}

export async function deploy(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, [
    { name: 'name' },
    { name: 'yes', short: 'y', boolean: true },
    { name: 'help', short: 'h', boolean: true },
  ]);
  if (flagOn(parsed, 'help')) {
    io.out(HELP);
    return 0;
  }
  if (parsed.positionals.length > 0) throw new UsageError(`引数が多すぎます: ${parsed.positionals.join(' ')}`);
  const name = flagValue(parsed, 'name') ?? 'tasklog';
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw new UsageError('--name は英小文字・数字・ハイフンで指定してください');
  const yes = flagOn(parsed, 'yes');
  if (!yes && !io.interactive) throw new UsageError('デプロイするには --yes を付けてください');

  const server = io.env.TASKLOG_SERVER_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), 'server');
  const shippedFile = path.join(server, 'ssr', 'wrangler.json');
  if (!existsSync(shippedFile)) {
    throw new UsageError(
      'デプロイするビルドが同梱されていません。npm の tasklog-cli から実行してください（npx tasklog-cli@latest deploy）'
    );
  }
  const shipped = parse(readFileSync(shippedFile, 'utf8'));
  if (!isShipped(shipped)) throw new UsageError(`${shippedFile} を読み取れません`);

  const dir = mkdtempSync(path.join(tmpdir(), 'tasklog-deploy-'));
  try {
    const job: Job = { io, config: path.join(dir, 'wrangler.json'), report: path.join(dir, 'report.ndjson') };
    const writeConfig = (resources: Resources | null) =>
      writeFileSync(job.config, JSON.stringify(configFor(server, shipped, name, resources)));

    const survey = (): { resources: Resources | null; plan: Plan } => {
      // Looking the Worker up needs a config too. Its database and bucket are known only afterwards.
      writeConfig(null);
      const live = fetchBindings(job, name);
      const resources = live && resourcesOf(live, shipped, name);
      writeConfig(resources);
      return { resources, plan: resources ? fetchPlan(job, name) : 'install' };
    };

    const seen = survey();
    if (!yes) {
      if (!(await confirmed(io, seen.plan, name))) {
        io.err('中止しました');
        return 1;
      }
      // The question can wait for minutes. A Worker that changed meanwhile is not the one that was agreed to.
      if (!isDeepStrictEqual(survey(), seen)) throw new Stop('確認中に Worker の状態が変わったため中止しました。もう一度実行してください');
    }
    io.out(seen.plan === 'update' ? update(job) : install(job));
    return 0;
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    io.err(`エラー: ${err.message}`);
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
