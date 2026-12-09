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
  'Node.js 22 以降が必要です。Cloudflare へのログインは wrangler のものを使います。',
  '先に npx wrangler login を実行するか、環境変数 CLOUDFLARE_API_TOKEN を設定してください。',
  '使えるアカウントが複数あるときは、どちらの方法でも環境変数 CLOUDFLARE_ACCOUNT_ID で指定してください。',
  '',
  '- Worker がなければ、Worker と D1・R2 を新しく作ります。',
  '- Worker があれば、いま使っている D1 と R2 のまま、マイグレーションを適用してから更新します。',
  '  workers.dev・カスタムドメイン・ルートと cron の設定は変えません。',
  '- 最初のデプロイが途中で止まっていた場合は、同じ D1 と R2 でやり直し、workers.dev と cron も設定し直します。',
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
/** The type Cloudflare reports for each kind of binding in the config. A kind not listed is matched by name alone. */
const BINDING_TYPES: Record<string, string | undefined> = { ai: 'ai', assets: 'assets', d1_databases: 'd1', r2_buckets: 'r2_bucket' };
/** Void adds this binding to check a version before it takes traffic. Tasklog runs without it. */
const VOID_BINDING = { name: '__VOID_VERSION_METADATA', type: 'version_metadata' };
/** Marks the version a first deploy uploads. An empty database alone does not tell a Tasklog install from another app. */
const TAG = 'tasklog-cli';
/** Tables every release has made. No other app is likely to have all three. */
const SCHEMA = ['issues', 'space_settings', 'wiki_revisions'];
const TABLES = "SELECT name FROM sqlite_master WHERE type = 'table'";
const MIGRATE = ['d1', 'migrations', 'apply', 'DB', '--remote'];
/** wrangler names the bucket it creates `<name>-storage`, and R2 takes 63 characters. */
const LONGEST_NEW_NAME = 55;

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

/** The version that takes traffic. */
interface Live {
  versionId: string;
  tag: unknown;
  bindings: Binding[];
}

interface Resources {
  databaseId: string;
  bucketName: string;
  /** Set on a bucket kept in one jurisdiction. Its name alone would point at another bucket. */
  jurisdiction: string | undefined;
}

interface Seen {
  versionId?: string;
  resources: Resources | null;
  plan: Plan;
}

interface Job {
  io: Io;
  name: string;
  server: string;
  shipped: Shipped;
  dir: string;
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

function dig(value: unknown, ...keys: (string | number)[]): unknown {
  let found = value;
  for (const key of keys) {
    if (typeof found !== 'object' || found === null) return undefined;
    found = (found as Record<string | number, unknown>)[key];
  }
  return found;
}

/**
 * Left alone, wrangler takes its account from a config near the working directory, and its target from CLOUDFLARE_ENV
 * and WRANGLER_CI_OVERRIDE_NAME, set in the shell or in a `.env` there. Each would send a command to another Worker
 * than the one that was looked up, so every command gets its own config, its own folder and both variables.
 */
function wrangler({ io, name, dir, config, report }: Job, captured: boolean, args: readonly string[]): Ran {
  return io.run('npx', ['--yes', WRANGLER, ...args, '--config', config, '--cwd', dir], captured, {
    CLOUDFLARE_ENV: '',
    WRANGLER_CI_OVERRIDE_NAME: name,
    WRANGLER_OUTPUT_FILE_PATH: report,
  });
}

const query = (job: Job, ...args: string[]): Ran => wrangler(job, true, args);

function jsonOf(ran: Ran): unknown {
  if (ran.status !== 0) throw new Stop(`${ran.stdout}${ran.stderr}`.trim() || 'wrangler が失敗しました');
  const json = parse(ran.stdout);
  if (json === undefined) throw new Stop(`wrangler の出力を読み取れませんでした: ${ran.stdout.slice(0, 200)}`);
  return json;
}

function step(job: Job, args: readonly string[], failed = '上の wrangler のエラーを確認して、もう一度実行してください'): void {
  if (wrangler(job, false, args).status !== 0) throw new Stop(`デプロイを中止しました。${failed}`);
}

/** The last thing a step reported under one type. wrangler appends one JSON object per line. */
function reported({ report }: Job, type: string): unknown {
  const lines = existsSync(report) ? readFileSync(report, 'utf8').split('\n') : [];
  return lines.map(parse).findLast((entry) => dig(entry, 'type') === type);
}

function fetchLive(job: Job): Live | null {
  const { name } = job;
  const status = query(job, 'deployments', 'status', '--name', name, '--json');
  if (status.status !== 0 && `${status.stdout}${status.stderr}`.includes(NO_SUCH_WORKER)) return null;

  const versions = dig(jsonOf(status), 'versions');
  // Versions that share the traffic can use different databases, so there would be no single one to keep.
  const versionId = Array.isArray(versions) && versions.length === 1 ? dig(versions, 0, 'version_id') : undefined;
  if (!isText(versionId)) {
    throw new Stop(`Worker「${name}」の稼働中の版を 1 つに決められません。複数の版にトラフィックを分けているなら、1 つに戻してください`);
  }

  const version = jsonOf(query(job, 'versions', 'view', versionId, '--name', name, '--json'));
  const bindings = dig(version, 'resources', 'bindings');
  // Skipping a binding that cannot be read would hide a setting the update removes.
  if (!Array.isArray(bindings) || !bindings.every(isBinding)) throw new Stop(`Worker「${name}」の設定を読み取れませんでした`);
  return { versionId, tag: dig(version, 'annotations', 'workers/tag'), bindings };
}

/** The wrangler config of this deploy. JSON drops the undefined keys: without ids, wrangler creates the database and the bucket. */
function configFor({ name, server, shipped }: Job, resources: Resources | null): Record<string, unknown> {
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

/** Every name the config binds, with the type Cloudflare reports for it. */
function boundBy(config: Record<string, unknown>): { name: unknown; type: string | undefined }[] {
  // The config names each binding under `binding`, whether its kind holds one or a list.
  const bindings = Object.entries(config).flatMap(([kind, entries]) =>
    [entries].flat().map((entry) => ({ name: dig(entry, 'binding'), type: BINDING_TYPES[kind] }))
  );
  const vars = Object.entries(isRecord(config.vars) ? config.vars : {}).map(([name, value]) => ({
    name,
    type: typeof value === 'string' ? 'plain_text' : 'json',
  }));
  return [...bindings, ...vars];
}

function resourcesOf(job: Job, { bindings }: Live): Resources {
  const database = bindings.find((binding) => binding.name === 'DB' && binding.type === 'd1');
  const storage = bindings.find((binding) => binding.name === 'STORAGE' && binding.type === 'r2_bucket');
  if (!isText(database?.database_id) || !isText(storage?.bucket_name)) {
    throw new Stop(
      `Worker「${job.name}」は Tasklog のものではないようです（D1 の DB と R2 の STORAGE がそろっていません）。--name で別の名前を指定してください`
    );
  }
  // A name the deploy binds stays only as the same kind of thing: a secret of that name would be replaced. Any other
  // name stays as a secret or a variable.
  const ours = [VOID_BINDING, ...boundBy(configFor(job, null))];
  const kept = ({ name, type }: Binding) => {
    const our = ours.find((binding) => binding.name === name);
    return our ? (our.type ?? type) === type : KEPT_TYPES.includes(type);
  };
  const lost = bindings.filter((binding) => !kept(binding)).map((binding) => binding.name);
  if (lost.length > 0) {
    throw new Stop(
      `Worker「${job.name}」を更新するとバインディング ${lost.join('、')} が外れるため中止しました。README の「Cloudflare Workers へのデプロイ」を見て bun run deploy で更新してください`
    );
  }
  const { jurisdiction } = storage;
  return {
    databaseId: database.database_id,
    bucketName: storage.bucket_name,
    jurisdiction: isText(jurisdiction) ? jurisdiction : undefined,
  };
}

function fetchPlan(job: Job, { tag }: Live): Plan {
  const { name } = job;
  const answer = dig(jsonOf(query(job, 'd1', 'execute', 'DB', '--remote', '--json', '--command', TABLES)), 0);
  const rows = dig(answer, 'success') === true ? dig(answer, 'results') : undefined;
  const tables = Array.isArray(rows) ? rows.map((row) => dig(row, 'name')) : null;
  if (!tables?.every(isText)) throw new Stop('データベースの状態を読み取れませんでした');
  if (SCHEMA.every((table) => tables.includes(table))) return 'update';
  // D1 and SQLite keep tables of their own, and migrating starts by making `d1_migrations`.
  if (!tables.every((table) => /^(_cf_|sqlite_|d1_migrations$)/.test(table))) {
    throw new Stop(
      `Worker「${name}」の D1 は別のアプリのもののため中止しました。--name で別名を指定するか、Tasklog なら README の「Cloudflare Workers へのデプロイ」を見て bun run deploy で更新してください`
    );
  }
  if (tag !== TAG) {
    throw new Stop(
      `Worker「${name}」は D1 が空で、このコマンドで作ったか確認できないため中止しました。Tasklog の入れかけなら Worker と D1・R2 を削除して再実行し、別のアプリなら --name で別の名前を指定してください`
    );
  }
  return 'resume';
}

function survey(job: Job): Seen {
  const writeConfig = (resources: Resources | null) => writeFileSync(job.config, JSON.stringify(configFor(job, resources)));
  // Looking the Worker up needs a config too. Its database and bucket are known only afterwards.
  writeConfig(null);
  const live = fetchLive(job);
  if (!live) {
    if (job.name.length > LONGEST_NEW_NAME) {
      throw new Stop(
        `Worker「${job.name}」の名前が長すぎます（新しく作るときは ${LONGEST_NEW_NAME} 文字まで）。--name で ${LONGEST_NEW_NAME} 文字以内の名前を指定してください`
      );
    }
    return { resources: null, plan: 'install' };
  }
  const resources = resourcesOf(job, live);
  writeConfig(resources);
  return { versionId: live.versionId, resources, plan: fetchPlan(job, live) };
}

async function confirmed({ io, name }: Job, plan: Plan): Promise<boolean> {
  const what = {
    install: `Worker「${name}」と D1・R2 を新しく作り、Tasklog ${VERSION} をデプロイします`,
    resume: `Worker「${name}」は初回デプロイ途中です。Tasklog ${VERSION} のデプロイと workers.dev・cron の設定をやり直します`,
    update: `Worker「${name}」を Tasklog ${VERSION} に更新します`,
  }[plan];
  return /^y(es)?$/i.test((await io.ask(`${what}。実行しますか？ [y/N] `)).trim());
}

function install(job: Job, plan: Plan): string {
  const { name } = job;
  // wrangler creates the database and the bucket before it uploads the Worker, and a rerun cannot create them twice.
  const leftovers = `上の wrangler のエラーを直し、D1「${name}-db」や R2「${name}-storage」ができていれば削除して再実行するか、--name で別の名前を指定してください`;
  step(job, ['deploy', '--tag', TAG], plan === 'install' ? leftovers : undefined);
  step(job, MIGRATE);
  // wrangler prints the address hundreds of lines above, before the migrations.
  const targets = dig(reported(job, 'deploy'), 'targets');
  const url = Array.isArray(targets)
    ? targets.find((target): target is string => isText(target) && target.startsWith('https://'))
    : undefined;
  return `Tasklog ${VERSION} をデプロイしました。最初に登録した人が管理者になります。すぐに${url ? ` ${url} ` : '上の URL '}を開いて、管理者を登録してください。`;
}

function update(job: Job): string {
  // An update migrates first, so the new code never meets the old schema.
  step(job, MIGRATE);
  // `wrangler deploy` also resets how the Worker is reached: it turns workers.dev back on for someone who turned it
  // off. Uploading a version and sending traffic to it leaves workers.dev, custom domains, routes and cron alone.
  step(job, ['versions', 'upload']);
  const versionId = dig(reported(job, 'version-upload'), 'version_id');
  if (!isText(versionId)) throw new Stop('アップロードした版を読み取れませんでした。もう一度実行してください');
  step(job, ['versions', 'deploy', `${versionId}@100%`, '--yes']);
  return `Tasklog ${VERSION} に更新しました。`;
}

function readShipped(server: string): Shipped {
  const file = path.join(server, 'ssr', 'wrangler.json');
  if (!existsSync(file)) {
    throw new UsageError(
      'デプロイするビルドが同梱されていません。npm の tasklog-cli から実行してください（npx tasklog-cli@latest deploy）'
    );
  }
  const shipped = parse(readFileSync(file, 'utf8'));
  if (!isShipped(shipped)) throw new UsageError(`${file} を読み取れません`);
  return shipped;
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
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    throw new UsageError('--name は英小文字・数字・ハイフンで 63 文字以内、先頭と末尾は英小文字か数字にしてください');
  }
  const yes = flagOn(parsed, 'yes');
  if (!yes && !io.interactive) throw new UsageError('デプロイするには --yes を付けてください');
  // wrangler reads the paths in its config from the folder of that config, not from here.
  const server = path.resolve(io.env.TASKLOG_SERVER_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), 'server'));
  const shipped = readShipped(server);

  const dir = mkdtempSync(path.join(tmpdir(), 'tasklog-deploy-'));
  try {
    const job: Job = { io, name, server, shipped, dir, config: path.join(dir, 'wrangler.json'), report: path.join(dir, 'report.ndjson') };
    const seen = survey(job);
    if (!yes) {
      if (!(await confirmed(job, seen.plan))) {
        io.err('中止しました');
        return 1;
      }
      // The question can wait for minutes. A Worker that changed meanwhile is not the one that was agreed to.
      const changed = !isDeepStrictEqual(survey(job), seen);
      if (changed) throw new Stop('確認中に Worker の状態が変わったため中止しました。もう一度実行してください');
    }
    io.out(seen.plan === 'update' ? update(job) : install(job, seen.plan));
    return 0;
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    io.err(`エラー: ${err.message}`);
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
