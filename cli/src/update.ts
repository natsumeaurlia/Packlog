import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isPatch, type BUILD } from '../../spec/build.ts';
import { FRESH_SQL, OPERATOR_SQL, RUNNING_SQL, type Installation, type UpdateJob } from '../../spec/updates.ts';
import { patchWorker } from './deploy.ts';
import type { Io } from './io.ts';
import { manifest, newestPatch, unpack, type Release } from './release.ts';

interface Job extends UpdateJob {
  candidate_id: string;
  actor: number;
  session_id: number;
  source_worker: string;
  source_build: string;
  target_build: string;
  integrity: string;
}

function config(io: Io) {
  function required(key: string) {
    const value = io.env[key];
    if (!value) throw new Error('設定不足 ' + key);
    return value;
  }
  const origin = required('TASKLOG_ORIGIN');
  const name = required('TASKLOG_WORKER');
  if (!origin.startsWith('https://') || new URL(origin).origin !== origin || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name))
    throw new Error('配備先を確認してください');
  const resources = {
    databaseId: required('TASKLOG_DATABASE_ID'),
    bucketName: required('TASKLOG_BUCKET'),
    jurisdiction: io.env.TASKLOG_JURISDICTION || undefined,
  };
  const account = required('CLOUDFLARE_ACCOUNT_ID');
  const token = required('CLOUDFLARE_API_TOKEN');
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/d1/database/${encodeURIComponent(resources.databaseId)}/query`;
  async function query<T>(sql: string, ...params: (string | number)[]): Promise<T[]> {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ sql, params }),
    });
    if (!response.ok) throw new Error('D1 の照会に失敗しました');
    const data = await response.json<{ success: boolean; result: { success: boolean; results: T[] }[] }>();
    if (!data.success || !data.result[0]?.success || !Array.isArray(data.result[0].results)) throw new Error('D1 の結果を確認できません');
    return data.result[0].results;
  }
  return { name, origin, resources, query, runId: required('GITHUB_RUN_ID') };
}
type Target = ReturnType<typeof config>;
const fetchLive = (origin: string, route: string) =>
  fetch(origin + route, { redirect: 'error', headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(10000) });
async function liveBuild(origin: string) {
  const response = await fetchLive(origin, '/api/health');
  if (!response.ok) return null;
  const { build, status, service } = await response.json<{ build?: typeof BUILD; status: string; service: string }>();
  return status === 'ok' && service === 'tasklog' && build?.distribution === 'official' ? build : null;
}
async function healthy(origin: string, release: Release) {
  const build = await liveBuild(origin);
  if (build?.buildId !== release.buildId || build.version !== release.version) return false;
  const bootstrap = await fetchLive(origin, '/api/bootstrap');
  if (!bootstrap.ok || (await bootstrap.json<{ build?: typeof BUILD }>()).build?.buildId !== release.buildId) return false;
  const page = await fetchLive(origin, '/');
  const html = await page.text();
  const js = html.match(/<script [^>]*src="(\/assets\/[\w.-]+\.js)"/)?.[1];
  if (!page.ok || !js || !html.includes(`name="tasklog-build" content="${release.buildId}"`)) return false;
  const asset = await fetchLive(origin, js);
  return asset.ok && !!asset.headers.get('content-type')?.includes('javascript') && (await asset.text()).includes(release.buildId);
}

async function verify(io: Io, worker: ReturnType<typeof patchWorker>, origin: string, version: string, release: Release) {
  let confirmedFailures = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await io.sleep(10000);
    try {
      if (worker.current() !== version) continue;
      if (await healthy(origin, release)) return true;
      confirmedFailures++;
    } catch (err) {
      io.err(`稼働確認を再試行します（${err instanceof Error ? err.name : '通信エラー'}）`);
      // Unreachable is inconclusive: a timeout alone never authorizes rollback.
      continue;
    }
  }
  if (confirmedFailures !== 3) throw new Error('稼働状況が不明です');
  return false;
}

const idle = `NOT EXISTS (SELECT 1 FROM update_jobs WHERE ${RUNNING_SQL})`;
const eligible = `created_at BETWEEN unixepoch()-1800 AND unixepoch() AND EXISTS (
    SELECT 1 FROM update_install i WHERE i.id=1 AND ${FRESH_SQL}
    AND i.worker_version=source_worker AND i.build_id=source_build AND i.candidate_id=update_jobs.candidate_id
    AND i.target_version=update_jobs.target_version AND i.target_build=update_jobs.target_build AND i.integrity=update_jobs.integrity)`;
async function claim({ query, runId }: Target, id: string) {
  const pending = "(status='queued' OR (status='unknown' AND reason='dispatch')) AND run_id IS NULL";
  const job = (await query<Job>(`SELECT * FROM update_jobs WHERE id=? AND ${pending}`, id)).at(0);
  if (!job) return null;
  const claimed = (
    await query<Job>(
      `UPDATE update_jobs SET run_id=?,status='checking',reason=NULL,updated_at=unixepoch()
    WHERE id=? AND ${pending} AND ${eligible} AND ${OPERATOR_SQL} RETURNING *`,
      runId,
      id,
      job.actor,
      job.session_id
    )
  ).at(0);
  if (!claimed)
    await query(`UPDATE update_jobs SET status='failed',reason='permission',updated_at=unixepoch() WHERE id=? AND ${pending}`, id);
  return claimed;
}
async function checkMigrations({ query }: Target, names: string[]) {
  const applied = await query<{ name: string }>('SELECT name FROM d1_migrations ORDER BY name');
  if (
    !isDeepStrictEqual(
      applied.map((row) => row.name),
      names
    )
  )
    throw new Error('移行履歴が一致しません');
}
async function record(target: Target, source: Installation, reason: string | null, release?: Release) {
  const candidate = release
    ? createHash('sha256')
        .update(JSON.stringify([source.worker_version, source.build_id, release.version, release.buildId, release.integrity]))
        .digest('hex')
    : null;
  const set =
    release && candidate
      ? 'candidate_id=?,target_version=?,target_build=?,integrity=?,reason=NULL'
      : "candidate_id=NULL,target_version=NULL,target_build=NULL,integrity=NULL,reason=NULLIF(?,'')";
  const values = release && candidate ? [candidate, release.version, release.buildId, release.integrity] : [reason ?? ''];
  await target.query(
    `UPDATE update_install SET ${set},checked_at=unixepoch()
    WHERE id=1 AND worker_version=? AND build_id=? AND ${idle}`,
    ...values,
    source.worker_version,
    source.build_id
  );
}

async function run(io: Io, dir: string, target: Target, id: string | undefined) {
  const { query, origin, resources, name, runId } = target;
  const job = id ? await claim(target, id) : null;
  if (id && !job) return 1;
  const source = (await query<Installation>('SELECT * FROM update_install WHERE id=1')).at(0);
  if (!source) throw new Error('対象が未登録です');
  let switching = false;
  let reason = 'check';
  const finish = async (status: UpdateJob['status'], detail = '') => {
    const rows = await query(
      `UPDATE update_jobs SET status=?,reason=NULLIF(?,''),updated_at=unixepoch()
      WHERE id=? AND run_id=? AND status IN ('checking','switching','verifying') RETURNING id`,
      status,
      detail,
      id!,
      runId
    );
    if (!rows.length) throw new Error('実行記録を保存できません');
  };
  try {
    const live = await liveBuild(origin);
    if (!live || source.build_id !== live.buildId) throw new Error('稼働版が一致しません');
    const before = manifest(io, dir, live.version);
    if (before.buildId !== live.buildId) throw new Error('公式ビルドと一致しません');
    const version = job?.target_version ?? newestPatch(io, live.version);
    if (!version) {
      await record(target, source, null);
      io.out('新しいパッチはありません');
      return 0;
    }
    if (!isPatch(live.version, version)) throw new Error('更新先の版が正しくありません');
    const release = manifest(io, dir, version);
    if (release.from !== live.version || before.migrations !== release.migrations) {
      if (job) throw new Error('手動更新が必要です');
      await record(target, source, 'manual');
      io.out('手動更新が必要です');
      return 0;
    }
    if (
      job &&
      (job.integrity !== release.integrity ||
        job.target_build !== release.buildId ||
        job.source_worker !== source.worker_version ||
        job.source_build !== source.build_id)
    )
      throw new Error('更新候補が一致しません');
    const { server, names } = await unpack(io, dir, release);
    const worker = patchWorker(io, dir, server, name, resources);
    worker.check(source.worker_version);
    await checkMigrations(target, names);
    if (!(await healthy(origin, before))) throw new Error('配備先の動作を確認できません');
    if (!job) {
      await record(target, source, null, release);
      io.out(`v${version} を確認しました`);
      return 0;
    }
    const uploaded = worker.upload();
    worker.check(source.worker_version);
    await checkMigrations(target, names);
    reason = 'permission';
    const ready = await query(
      `UPDATE update_jobs SET status='switching',target_worker=?,updated_at=unixepoch()
      WHERE id=? AND run_id=? AND status='checking' AND ${eligible} AND ${OPERATOR_SQL} RETURNING id`,
      uploaded,
      job.id,
      runId,
      job.actor,
      job.session_id
    );
    if (!ready.length) throw new Error('切り替えできません');
    switching = true;
    reason = 'verify';
    worker.switchTo(uploaded);
    await finish('verifying');
    if (await verify(io, worker, origin, uploaded, release)) {
      await finish('done');
      io.out(`v${version} に更新しました`);
      return 0;
    }
    await checkMigrations(target, names);
    worker.check(uploaded);
    worker.switchTo(source.worker_version);
    if (!(await verify(io, worker, origin, source.worker_version, before))) throw new Error('復旧を確認できません');
    await finish('restored', reason);
    io.err('元の版に復旧しました');
    return 1;
  } catch (err) {
    if (job) await finish(switching ? 'unknown' : 'failed', reason);
    else await record(target, source, 'check');
    throw err;
  }
}

export async function updateCommand(args: readonly string[], io: Io) {
  const usage = 'tasklog update --check | tasklog update --job <job-id>';
  if (args[0] === '--help') {
    io.out(usage);
    return 0;
  }
  if (!(args.length === 1 && args[0] === '--check') && !(args.length === 2 && args[0] === '--job' && /^[a-f0-9-]{36}$/.test(args[1]))) {
    io.err(usage);
    return 2;
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'tasklog-update-'));
  try {
    return await run(io, dir, config(io), args[1]);
  } catch (err) {
    io.err('更新を停止しました。' + (err instanceof Error ? err.message : '設定と稼働状況を確認してください'));
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
