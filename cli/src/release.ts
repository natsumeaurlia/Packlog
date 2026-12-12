import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isPatch } from '../../spec/build.ts';
import type { Io } from './io.ts';

const upstream = 'natsumeaurlia/Tasklog';
export interface Release {
  format: number;
  version: string;
  buildId: string;
  commit: string;
  integrity: string;
  migrations: string;
  from: string | null;
}
export function migrationDigest(dir: string) {
  const names = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const hash = createHash('sha256');
  for (const name of names)
    hash
      .update(name)
      .update('\0')
      .update(readFileSync(path.join(dir, name)))
      .update('\0');
  return { names, digest: hash.digest('hex') };
}
export function integrity(data: Uint8Array) {
  return 'sha512-' + createHash('sha512').update(data).digest('base64');
}
function run(io: Io, program: string, ...args: string[]) {
  const result = io.run(program, args, true);
  if (result.status !== 0) throw new Error('配布物を確認できません');
  return result.stdout.trim();
}
export function newestPatch(io: Io, current: string) {
  const tags = run(
    io,
    'gh',
    'release',
    'list',
    '--repo',
    upstream,
    '--exclude-drafts',
    '--exclude-pre-releases',
    '--limit',
    '100',
    '--json',
    'tagName',
    '--jq',
    '.[].tagName'
  );
  let best = current;
  for (const tag of tags.split('\n')) {
    if (tag.startsWith('v') && isPatch(best, tag.slice(1))) best = tag.slice(1);
  }
  return best === current ? null : best;
}
export function manifest(io: Io, dir: string, version: string): Release {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('安定版ではありません');
  const tag = 'v' + version;
  const flags = ['--repo', upstream];
  const released = run(
    io,
    'gh',
    'release',
    'view',
    tag,
    ...flags,
    '--json',
    'isDraft,isPrerelease,tagName',
    '--jq',
    'select(.isDraft == false and .isPrerelease == false) | .tagName'
  );
  if (released !== tag) throw new Error('公開済みの安定版ではありません');
  const sha = run(io, 'gh', 'api', `repos/${upstream}/commits/${tag}`, '--jq', '.sha');
  const file = path.join(dir, tag + '.json');
  run(io, 'gh', 'release', 'download', tag, ...flags, '--pattern', 'update.json', '--output', file);
  run(
    io,
    'gh',
    'attestation',
    'verify',
    file,
    ...flags,
    '--signer-workflow',
    upstream + '/.github/workflows/release.yml',
    '--source-ref',
    'refs/heads/main',
    '--source-digest',
    sha
  );
  const data: Release = JSON.parse(readFileSync(file, 'utf8'));
  if (
    data.format !== 1 ||
    data.version !== version ||
    data.commit !== sha ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !/^[a-f0-9-]{36}$/.test(data.buildId) ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(data.integrity) ||
    !/^[a-f0-9]{64}$/.test(data.migrations)
  ) {
    throw new Error('リリース情報が一致しません');
  }
  return data;
}

export async function unpack(io: Io, dir: string, release: Release) {
  const res = await fetch(`https://registry.npmjs.org/tasklog-cli/-/tasklog-cli-${release.version}.tgz`, {
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error('npm 配布物を取得できません');
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (integrity(bytes) !== release.integrity) throw new Error('npm 配布物が一致しません');
  const file = path.join(dir, 'package.tgz');
  writeFileSync(file, bytes);
  run(io, 'tar', '-xzf', file, '-C', dir, 'package/dist/server', 'package/package.json');
  const server = path.join(dir, 'package/dist/server');
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package/package.json'), 'utf8'));
  const html = readFileSync(path.join(server, 'client/index.html'), 'utf8');
  const migrations = migrationDigest(path.join(server, 'migrations'));
  if (
    pkg.name !== 'tasklog-cli' ||
    pkg.version !== release.version ||
    !html.includes(`name="tasklog-build" content="${release.buildId}"`) ||
    !migrations.names.length ||
    migrations.digest !== release.migrations
  )
    throw new Error('配布内容が一致しません');
  return { server, names: migrations.names };
}
