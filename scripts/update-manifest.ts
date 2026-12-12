import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { integrity, migrationDigest, type Release } from '../cli/src/release.ts';
import { VERSION } from '../spec/version.ts';
import { isPatch } from '../spec/build.ts';

const { TAG, GITHUB_SHA: commit, TASKLOG_RELEASE_BUILD_ID: buildId, TASKLOG_PATCH_RANGE: range } = process.env;
const pkg = JSON.parse(readFileSync('cli/package.json', 'utf8'));
if (TAG !== 'v' + VERSION || pkg.version !== VERSION || !buildId || !commit) throw new Error('Release version or build ID mismatch');
for (const side of ['client', 'ssr']) {
  const dir = 'cli/dist/server/' + side;
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' });
  if (!files.some((file) => file.endsWith('.js') && readFileSync(dir + '/' + file, 'utf8').includes(buildId)))
    throw new Error('Missing build ID in ' + side);
}
const [from] = range?.split('..') ?? [];
const release: Release = {
  format: 1,
  version: VERSION,
  commit,
  buildId,
  integrity: integrity(readFileSync(`cli/tasklog-cli-${VERSION}.tgz`)),
  migrations: migrationDigest('cli/dist/server/migrations').digest,
  from: from && range === from + '..' + VERSION && isPatch(from, VERSION) ? from : null,
};
writeFileSync('release-assets/update.json', JSON.stringify(release, null, 2) + '\n');
