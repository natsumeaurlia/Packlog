import { isPatch } from '../spec/build.ts';
import type { Bundle, Installer, Release } from './types.ts';

const releases = 'https://github.com/natsumeaurlia/Tasklog/releases/download/';
const binary = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export async function digest(data: BufferSource) {
  const bytes = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}
async function download(version: string, file: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a stable version');
  const response = await fetch(releases + 'v' + version + '/' + file, { redirect: 'follow', signal: AbortSignal.timeout(45000) });
  if (!response.ok || Number(response.headers.get('Content-Length')) > 24 * 1024 * 1024) throw new Error('Release unavailable');
  return response;
}
export async function newestPatch(current: string) {
  const response = await fetch('https://registry.npmjs.org/tasklog-cli', {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Registry unavailable');
  const { versions } = await response.json<{ versions: Record<string, unknown> }>();
  let best = current;
  for (const version of Object.keys(versions)) if (isPatch(best, version)) best = version;
  return best === current ? null : best;
}
export async function manifest(installer: Installer, version: string): Promise<Release> {
  const response = await download(version, 'update.json');
  const { payload, signature } = await response.json<{ payload: string; signature: string }>();
  const key = await crypto.subtle.importKey('spki', binary(installer.publicKey), 'Ed25519', false, ['verify']);
  if (!(await crypto.subtle.verify('Ed25519', key, binary(signature), new TextEncoder().encode(payload))))
    throw new Error('Invalid release signature');
  const data: Release = JSON.parse(payload);
  if (
    data.format !== 1 ||
    data.version !== version ||
    !/^[a-f0-9]{40}$/.test(data.commit) ||
    !/^[a-f0-9-]{36}$/.test(data.buildId) ||
    !/^[a-f0-9]{64}$/.test(data.integrity)
  )
    throw new Error('Invalid release');
  return data;
}
export async function downloadBundle(release: Release) {
  const bytes = await (await download(release.version, 'tasklog-worker.json')).arrayBuffer();
  if ((await digest(bytes)) !== release.integrity) throw new Error('Invalid release digest');
  const bundle: Bundle = JSON.parse(new TextDecoder().decode(bytes));
  if (
    !bundle.modules['index.js'] ||
    !Object.values(bundle.modules).some((text) => text.includes(release.buildId)) ||
    !atob(bundle.assets['/index.html'].data).includes(`name="tasklog-build" content="${release.buildId}"`)
  )
    throw new Error('Invalid release content');
  return bundle;
}
