import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
const KEPT_TYPES: readonly string[] = ['secret_text', 'plain_text', 'json'];
/** Void adds this binding to check a version before it takes traffic. Tasklog runs without it. */
const VOID_BINDING = '__VOID_VERSION_METADATA';

/** A reason to stop that the person can act on, shown without a stack trace. */
class Stop extends Error {}

interface Binding {
  name: string;
  type: string;
  database_id?: string;
  bucket_name?: string;
}

/** The D1 database and R2 bucket a deployed Worker uses. */
interface Resources {
  databaseId: string;
  bucketName: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Counts the table wrangler and Void both record applied migrations in: 1 once a database has been migrated, 0 before. */
const MIGRATED_QUERY = "SELECT COUNT(*) AS migrated FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'";

/** Runs wrangler. With `report`, wrangler also appends what it did to that file, one JSON object per line. */
function wrangler(io: Io, args: readonly string[], capture: boolean, report?: string): Ran {
  return io.run('npx', ['--yes', WRANGLER, ...args], capture, report ? { WRANGLER_OUTPUT_FILE_PATH: report } : undefined);
}

/** The last thing of one kind that wrangler wrote to its report, or nothing when it wrote none. */
function reported(report: string, type: string): Record<string, unknown> {
  const lines = existsSync(report) ? readFileSync(report, 'utf8').split('\n').reverse() : [];
  for (const line of lines) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(entry) && entry.type === type) return entry;
  }
  return {};
}

/** What a captured wrangler run printed, as JSON. A failed run stops the deploy with wrangler's own words. */
function jsonOf(ran: Ran): unknown {
  if (ran.status !== 0) throw new Stop(`${ran.stdout}${ran.stderr}`.trim() || 'wrangler が失敗しました');
  try {
    return JSON.parse(ran.stdout);
  } catch {
    throw new Stop(`wrangler の出力を読み取れませんでした: ${ran.stdout.slice(0, 200)}`);
  }
}

/** The bindings of the version that takes traffic, or null when the account has no Worker of that name. */
function liveBindings(io: Io, name: string): Binding[] | null {
  const status = wrangler(io, ['deployments', 'status', '--name', name, '--json'], true);
  if (status.status !== 0 && `${status.stdout}${status.stderr}`.includes(NO_SUCH_WORKER)) return null;

  const deployment = jsonOf(status);
  const version = isRecord(deployment) && Array.isArray(deployment.versions) ? (deployment.versions as unknown[]).at(0) : undefined;
  const versionId = isRecord(version) ? version.version_id : undefined;
  if (typeof versionId !== 'string') throw new Stop(`Worker「${name}」の稼働中の版を読み取れませんでした`);

  const view = jsonOf(wrangler(io, ['versions', 'view', versionId, '--name', name, '--json'], true));
  const bindings = isRecord(view) && isRecord(view.resources) ? view.resources.bindings : undefined;
  if (!Array.isArray(bindings)) throw new Stop(`Worker「${name}」の設定を読み取れませんでした`);
  return (bindings as unknown[]).filter(
    (binding): binding is Binding & Record<string, unknown> =>
      isRecord(binding) && typeof binding.name === 'string' && typeof binding.type === 'string'
  );
}

/** The names the shipped Worker binds, whatever kind of binding each one is. */
function bindingNames(config: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  for (const value of Object.values(config)) {
    for (const entry of Array.isArray(value) ? (value as unknown[]) : [value]) {
      if (isRecord(entry) && typeof entry.binding === 'string') names.add(entry.binding);
    }
  }
  return names;
}

/** Finds the database and bucket to keep. Refuses a Worker that is not Tasklog, and one that would lose a binding. */
function resourcesOf(live: readonly Binding[], shipped: ReadonlySet<string>, name: string): Resources {
  const databaseId = live.find((binding) => binding.name === 'DB' && binding.type === 'd1')?.database_id;
  const bucketName = live.find((binding) => binding.name === 'STORAGE' && binding.type === 'r2_bucket')?.bucket_name;
  if (!databaseId || !bucketName) {
    throw new Stop(
      `Worker「${name}」は Tasklog のものではないようです（D1 の DB と R2 の STORAGE がありません）。--name で別の名前を指定してください`
    );
  }
  const lost = live
    .filter((binding) => !KEPT_TYPES.includes(binding.type) && binding.name !== VOID_BINDING && !shipped.has(binding.name))
    .map((binding) => binding.name);
  if (lost.length > 0) {
    throw new Stop(
      `Worker「${name}」には、このコマンドで更新すると外れる設定があります: ${lost.join('、')}。リポジトリを clone して bun run deploy で更新してください`
    );
  }
  return { databaseId, bucketName };
}

/** Whether the Worker's database was ever migrated. A first deploy that stopped after its upload never got that far. */
function migrated(io: Io, config: string): boolean {
  const answer = jsonOf(wrangler(io, ['d1', 'execute', 'DB', '--remote', '--json', '--command', MIGRATED_QUERY, '--config', config], true));
  const statement = Array.isArray(answer) ? (answer as unknown[]).at(0) : undefined;
  const row = isRecord(statement) && Array.isArray(statement.results) ? (statement.results as unknown[]).at(0) : undefined;
  if (!isRecord(row) || typeof row.migrated !== 'number') throw new Stop('データベースの状態を読み取れませんでした');
  return row.migrated > 0;
}

/** Writes the wrangler config for this deploy. Without `resources`, wrangler creates the database and the bucket. */
function writeConfig(dir: string, server: string, shipped: Record<string, unknown>, name: string, resources: Resources | null): string {
  const config = {
    ...shipped,
    name,
    // A build made beside Void's lock file names the account of whoever built it.
    account_id: undefined,
    main: path.join(server, 'ssr', String(shipped.main)),
    assets: { ...(isRecord(shipped.assets) ? shipped.assets : {}), directory: path.join(server, 'client') },
    d1_databases: [
      { binding: 'DB', migrations_dir: path.join(server, 'migrations'), ...(resources && { database_id: resources.databaseId }) },
    ],
    r2_buckets: [{ binding: 'STORAGE', ...(resources && { bucket_name: resources.bucketName }) }],
    keep_vars: true,
  };
  const file = path.join(dir, 'wrangler.json');
  writeFileSync(file, JSON.stringify(config));
  return file;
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

  const server = io.env.TASKLOG_SERVER_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'server');
  const shippedFile = path.join(server, 'ssr', 'wrangler.json');
  if (!existsSync(shippedFile)) {
    throw new UsageError(
      'デプロイするビルドが同梱されていません。npm の tasklog-cli から実行してください（npx tasklog-cli@latest deploy）'
    );
  }
  const shipped: unknown = JSON.parse(readFileSync(shippedFile, 'utf8'));
  if (!isRecord(shipped)) throw new UsageError(`${shippedFile} を読み取れません`);

  try {
    const live = liveBindings(io, name);
    const resources = live && resourcesOf(live, bindingNames(shipped), name);
    if (!flagOn(parsed, 'yes') && !io.interactive) throw new UsageError('デプロイするには --yes を付けてください');

    const dir = mkdtempSync(path.join(tmpdir(), 'tasklog-deploy-'));
    try {
      const config = writeConfig(dir, server, shipped, name, resources);
      // A first deploy that stopped after its upload left a Worker with no address, no schedule and no tables.
      // Running the first deploy again finishes it. An update would leave the address and the schedule unset.
      const installing = !resources || !migrated(io, config);
      if (!flagOn(parsed, 'yes')) {
        const plan = !resources
          ? `Worker「${name}」と D1・R2 を新しく作り、Tasklog ${VERSION} をデプロイします`
          : installing
            ? `Worker「${name}」は最初のデプロイが終わっていません。Tasklog ${VERSION} のデプロイをやり直します`
            : `Worker「${name}」を Tasklog ${VERSION} に更新します`;
        const answer = await io.ask(`${plan}。実行しますか？ [y/N] `);
        if (!/^y(es)?$/i.test(answer.trim())) {
          io.err('中止しました');
          return 1;
        }
      }
      const report = path.join(dir, 'report.ndjson');
      const step = (...args: string[]) => {
        if (wrangler(io, [...args, '--config', config], false, report).status !== 0)
          throw new Stop('デプロイを中止しました。上の wrangler のエラーを確認して、もう一度実行してください');
      };
      const migrate = () => step('d1', 'migrations', 'apply', 'DB', '--remote');

      if (installing) {
        // A new install has no database until the first upload.
        step('deploy');
        migrate();
        // wrangler prints the address hundreds of lines above, before the migrations.
        const targets = reported(report, 'deploy').targets;
        const url = (Array.isArray(targets) ? (targets as unknown[]) : []).find(
          (target): target is string => typeof target === 'string' && target.startsWith('https://')
        );
        io.out(
          `Tasklog ${VERSION} をデプロイしました。最初に登録した人が管理者になります。すぐに${url ? ` ${url} ` : '上の URL '}を開いて、管理者を登録してください。`
        );
      } else {
        // An update migrates first, so the new code never meets the old schema.
        migrate();
        // `wrangler deploy` also resets how the Worker is reached: it turns workers.dev back on for someone who turned it
        // off. Uploading a version and sending traffic to it leaves workers.dev, custom domains, routes and cron alone.
        step('versions', 'upload');
        const versionId = reported(report, 'version-upload').version_id;
        if (typeof versionId !== 'string') throw new Stop('アップロードした版を読み取れませんでした。もう一度実行してください');
        step('versions', 'deploy', `${versionId}@100%`, '--yes');
        io.out(`Tasklog ${VERSION} に更新しました。`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return 0;
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    io.err(`エラー: ${err.message}`);
    return 1;
  }
}
