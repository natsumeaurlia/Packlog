import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../../spec/client.ts';
import { RUNNING_SQL } from '../../spec/updates.ts';
import { VERSION } from '../../spec/version.ts';
import { cloudflare } from '../../updater/cloudflare.ts';
import type { Installer, Target } from '../../updater/types.ts';
import type { Io } from './io.ts';

export const UPDATER_TAG = 'tasklog-updater';
export const UPDATE_HELP = [
  '登録済みの Tasklog に更新専用 Worker を接続します。Tasklog 本体は配備しません。',
  '使い方: tasklog update [--name <Worker 名>] [--yes]',
  '稼働中の版と同じ公式 CLI を使ってください。配備先、許可する管理者、専用トークンを順に確認します。',
  '非対話実行では CLOUDFLARE_ACCOUNT_ID、TASKLOG_ORIGIN、TASKLOG_UPDATE_OPERATOR、TASKLOG_UPDATE_TOKEN を設定してください。',
].join('\n');

export function updaterAvailable(server: string) {
  return existsSync(path.join(server, '../updater.json')) && existsSync(path.join(server, '../updater.mjs'));
}

interface Installation {
  io: Io;
  server: string;
  name: string;
  dir: string;
  versionId: string;
  databaseId: string;
  bucketName: string;
  jurisdiction?: string;
  url?: string;
  interactive: boolean;
  sql: (statement: string) => Record<string, unknown>[];
  install: (name: string, config: string, secrets: string) => void;
}
export async function setupUpdates(install: Installation) {
  const { server, name, dir, io, versionId, databaseId, bucketName, jurisdiction, sql } = install;
  if (!updaterAvailable(server)) throw new UsageError('署名付き更新に対応した公式 npm 配布版が必要です');
  if (name.length > 55) throw new UsageError('更新専用 Worker を作るには本体の名前を55文字以内にしてください');
  const installer: Installer = JSON.parse(readFileSync(path.join(server, '../updater.json'), 'utf8'));
  if (installer.version !== VERSION || !installer.publicKey || !installer.buildId) throw new UsageError('更新用の配布情報を確認できません');
  async function input(key: string, label: string, hidden = false) {
    const value = io.env[key] || (install.interactive ? (await io.ask(label + ' ', hidden)).trim() : '');
    if (!value) throw new UsageError(key + ' を設定してください');
    return value;
  }
  const origin = io.env.TASKLOG_ORIGIN || install.url || (await input('TASKLOG_ORIGIN', 'Tasklog の公開 URL（https://...）'));
  if (!origin.startsWith('https://') || new URL(origin).origin !== origin)
    throw new UsageError('末尾に / のない HTTPS オリジンを指定してください');
  const account = await input('CLOUDFLARE_ACCOUNT_ID', 'Cloudflare のアカウント ID');
  const operator = await input('TASKLOG_UPDATE_OPERATOR', '管理者を登録してから、更新を許可する管理者のユーザー ID を入力してください。');
  if (!/^[\w.-]+$/.test(operator)) throw new UsageError('ユーザー ID を確認してください');
  const actor = sql(`SELECT id FROM users WHERE user_id='${operator}' AND role='admin' AND status='active'`).at(0)?.id;
  if (typeof actor !== 'number' || !Number.isSafeInteger(actor)) throw new UsageError('有効なスペース管理者を指定してください');
  if (sql(`SELECT id FROM update_jobs WHERE ${RUNNING_SQL} LIMIT 1`).length) throw new UsageError('前の更新の結果を確認してください');
  const health = await fetch(origin + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!health.ok) throw new UsageError('稼働状態を確認できません');
  const { build } = await health.json<{ build?: { distribution: string; buildId: string; version: string } }>();
  if (build?.distribution !== 'official' || build.version !== VERSION || build.buildId !== installer.buildId)
    throw new UsageError('本体と同じビルドの公式 CLI を使ってください');
  if (install.interactive && !io.env.TASKLOG_UPDATE_TOKEN)
    io.out('Cloudflare で更新専用トークンを作成してください。手順 https://developers.cloudflare.com/workers/authorization/workers/');
  const token = await input(
    'TASKLOG_UPDATE_TOKEN',
    `Cloudflare で「${name}」だけに Editor を付与した更新専用 API トークン（非表示）`,
    true
  );
  if (token === io.env.CLOUDFLARE_API_TOKEN) throw new UsageError('配備用と異なる専用トークンを作成してください');
  const target: Target = {
    name,
    origin,
    account,
    database: databaseId,
    bucket: bucketName,
    jurisdiction,
    runnerId: crypto.randomUUID(),
    installer,
  };
  await cloudflare(target, token).check(versionId);
  const updater = name + '-updates';
  const config = path.join(dir, 'updater.json');
  writeFileSync(
    config,
    JSON.stringify({
      name: updater,
      account_id: account,
      main: path.join(server, '../updater.mjs'),
      no_bundle: true,
      compatibility_date: '2026-03-27',
      workers_dev: false,
      preview_urls: false,
      triggers: { crons: ['* * * * *'] },
      vars: { TARGET: target },
      d1_databases: [{ binding: 'DB', database_id: databaseId }],
    })
  );
  const secrets = path.join(dir, 'updater-secrets.json');
  try {
    writeFileSync(secrets, JSON.stringify({ UPDATE_TOKEN: token }), { mode: 0o600, flag: 'wx' });
    install.install(updater, config, secrets);
  } finally {
    rmSync(secrets, { force: true });
  }
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  const enrolled = sql(`INSERT INTO update_install(id,runner_id,worker_version,build_id)
    SELECT 1,${quote(target.runnerId)},${quote(versionId)},${quote(build.buildId)}
    WHERE NOT EXISTS (SELECT 1 FROM update_jobs WHERE ${RUNNING_SQL})
    ON CONFLICT(id) DO UPDATE SET runner_id=excluded.runner_id,worker_version=excluded.worker_version,build_id=excluded.build_id,
      candidate_id=NULL,target_version=NULL,target_build=NULL,integrity=NULL,checked_at=NULL,reason=NULL,last_seen=NULL RETURNING id`);
  if (enrolled.length !== 1) throw new UsageError('実行中の更新を確認してください');
  sql(`INSERT OR IGNORE INTO update_operators(user_id) SELECT id FROM users WHERE id=${actor} AND role='admin' AND status='active'`);
  if (!sql(`SELECT user_id FROM update_operators WHERE user_id=${actor}`).length)
    throw new UsageError('更新担当者の登録を確認できませんでした');
  io.out(`更新専用 Worker「${updater}」を設定しました。次の定期実行で更新を確認します。`);
}
