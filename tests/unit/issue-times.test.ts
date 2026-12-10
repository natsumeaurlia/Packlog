import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as calendarRoute from '../../routes/api/dashboard/calendar.ics.ts';
import * as dashboardRoute from '../../routes/api/dashboard/index.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as jsonExportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as csvImportRoute from '../../routes/api/projects/[key]/import/csv.ts';
import * as batchRoute from '../../routes/api/projects/[key]/issues/batch.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as searchRoute from '../../routes/api/search/issues.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ORIGIN = 'https://tasklog.example.net';
const apiPath = '../../src/api.ts';
type Stmt = { bind(this: void, ...p: unknown[]): Stmt; first(this: void, ...a: unknown[]): Promise<unknown> };

function holdNextQuery(DB: D1Database, pattern: RegExp) {
  const db = DB as unknown as { prepare(this: void, sql: string): Stmt };
  const parked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let armed = true;
  const orig = db.prepare;
  const wrap = (s: Stmt, sql: string): Stmt => ({
    ...s,
    bind: (...p) => wrap(s.bind(...p), sql),
    first: async (...a) => {
      if (armed && pattern.test(sql)) {
        armed = false;
        parked.resolve();
        await gate.promise;
      }
      return s.first(...a);
    },
  });
  db.prepare = (sql) => wrap(orig(sql), sql);
  return { parked: parked.promise, release: () => gate.resolve() };
}

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: ORIGIN } as unknown as Env,
    {
      '/api/projects/:key/issues': issuesRoute,
      '/api/projects/:key/issues/batch': batchRoute,
      '/api/issues/:key': issueRoute,
      '/api/projects/:key/import/csv': csvImportRoute,
      '/api/projects/:key/export/json': jsonExportRoute,
      '/api/migration/json/import': jsonImportRoute,
      '/api/search/issues': searchRoute,
      '/api/dashboard': dashboardRoute,
      '/api/dashboard/calendar.ics': calendarRoute,
      '/api/gantt': ganttRoute,
    },
    { origin: ORIGIN }
  );
  const headers = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const req = (path: string, method = 'GET', body?: unknown) => app.request(path, { method, headers, body });
  const create = (b: Record<string, unknown>) => req('/api/projects/TASK/issues', 'POST', { summary: '時刻', ...b });
  const patch = (k: string, b: Record<string, unknown>) => req(`/api/issues/${k}`, 'PATCH', b);
  const one = (sql: string, ...p: (string | number)[]) => sqlite.prepare(sql).get(...p) as Record<string, string | number>;
  const times = (k: string) => {
    const r = one('SELECT start_date, start_time, due_date, due_time FROM issues WHERE issue_key = ?', k);
    return [r.start_date, r.start_time, r.due_date, r.due_time];
  };
  return { DB, sqlite, req, create, patch, one, times };
}

describe('issue times', () => {
  it('validates HH:MM and date normalization, clears time with date, and ignores batch times', async () => {
    const { req, create, patch, times } = await workspace();
    for (const due_time of ['25:00', '9:30', '18:00:00', '18時'])
      assert.equal((await create({ due_date: '2026-12-12', due_time })).data.error.code, 'INVALID_TIME');
    for (const b of [
      { start_time: '09:30' },
      { due_date: false, due_time: '09:30' },
      { due_date: ' \t ', due_time: '09:30' },
      { due_date: true, due_time: '09:30' },
    ])
      assert.equal((await create(b)).data.error.code, 'TIME_WITHOUT_DATE');
    const blank = (await create({ due_date: ' \t ' })).data.issue;
    assert.deepEqual([blank.due_date, blank.start_time, blank.due_time], ['', '', '']);
    assert.equal((await patch(blank.issue_key, { due_time: '18:00' })).data.error.code, 'TIME_WITHOUT_DATE');
    const batch = await req('/api/projects/TASK/issues/batch', 'POST', {
      issues: [{ summary: '一括', due_date: '2026-12-12', due_time: '18:00' }],
    });
    assert.equal(times(batch.data.issueKeys[0])[3], '');

    const key = (await create({ start_date: '2026-12-01', start_time: '09:30', due_date: '2026-12-12', due_time: '18:00' })).data.issue
      .issue_key as string;
    assert.equal((await patch(key, { start_date: '2026-12-02', due_date: '2026-12-13' })).status, 200);
    assert.deepEqual(times(key), ['2026-12-02', '09:30', '2026-12-13', '18:00']);
    const cleared = await patch(key, { due_date: '' });
    assert.deepEqual(times(key), ['2026-12-02', '09:30', '', '']);
    assert.deepEqual(
      cleared.data.changeLog.map((c: { label: string; old: string; new: string }) => `${c.label}:${c.old}->${c.new}`),
      ['期限日:2026-12-13->未設定', '期限時刻:18:00->未設定']
    );
    assert.equal((await patch(key, { start_time: '' })).data.issue.start_time, '');
    await patch(key, { due_date: '2026-12-20', due_time: '07:45' });
    assert.equal((await patch(key, { due_date: 0 })).status, 200);
    assert.deepEqual(times(key).slice(2), ['', '']);
    await patch(key, { due_date: '2026-12-20', due_time: '18:00' });
    for (const badDate of ['not-a-date', '2026-02-30', '2025-02-29'])
      assert.equal((await patch(key, { due_date: badDate })).data.error.code, 'TIME_WITHOUT_DATE');
    assert.equal((await create({ due_date: '2024-02-29', due_time: '09:30' })).status, 201);
    assert.deepEqual(times(key).slice(2), ['2026-12-20', '18:00']);
  });

  it('rejects concurrent date/time races with 409 so neither mixed states nor silent drops occur', async () => {
    const { DB, sqlite, req, create, patch, times } = await workspace();
    const race = async (
      init: Record<string, unknown>,
      first: Record<string, unknown>,
      second: Record<string, unknown>,
      after: string[],
      holdPattern = /UPDATE issues SET/
    ) => {
      const { issue_key: key } = (await create(init)).data.issue;
      const hold = holdNextQuery(DB, holdPattern);
      const inflight = patch(key, first);
      await hold.parked;
      assert.equal((await patch(key, second)).status, 200);
      hold.release();
      assert.equal((await inflight).status, 409);
      assert.deepEqual(times(key).slice(2), after);
      return key;
    };
    await race({ due_date: '2026-12-12' }, { due_time: '09:00' }, { due_date: '' }, ['', '']);
    await race({ due_date: '2026-12-12' }, { due_date: '2026-12-12', due_time: '09:00' }, { due_date: '' }, ['', '']);
    await race({ due_date: '2026-12-12', due_time: '09:00' }, { due_date: '2026-12-13', due_time: '09:00' }, { due_date: '' }, ['', '']);
    await race({ due_date: '2026-12-12' }, { due_date: '' }, { due_time: '09:00' }, ['2026-12-12', '09:00']);
    const pairKey = (await create({ start_date: '2026-12-10', start_time: '08:00', due_date: '2026-12-12', due_time: '17:00' })).data.issue
      .issue_key as string;
    const holdPair = holdNextQuery(DB, /UPDATE issues SET/);
    const inflightPair = patch(pairKey, { start_time: '09:00', due_time: '17:00' });
    await holdPair.parked;
    assert.equal((await patch(pairKey, { start_time: '08:00', due_time: '18:00' })).status, 200);
    holdPair.release();
    assert.equal((await inflightPair).status, 409);
    assert.deepEqual(times(pairKey), ['2026-12-10', '08:00', '2026-12-12', '18:00']);
    // Same-value PATCH (including with a comment) must still enforce pair guards before returning 200 or inserting comments.
    const sameKey = await race(
      { due_date: '2026-12-12', due_time: '17:00' },
      { due_time: '17:00', comment: 'same-time' },
      { due_date: '' },
      ['', ''],
      /SELECT \* FROM issues WHERE id = \? AND COALESCE/
    );
    const cmCount = sqlite
      .prepare(
        "SELECT COUNT(*) as n FROM issue_comments cm JOIN issues i ON i.id = cm.issue_id WHERE i.issue_key = ? AND cm.content = 'same-time'"
      )
      .get(sameKey) as { n: number };
    assert.equal(cmCount.n, 0);
    const paddedKey = (await create({ summary: '空白付き日付' })).data.issue.issue_key as string;
    sqlite.prepare("UPDATE issues SET due_date = ' 2031-05-05 ' WHERE issue_key = ?").run(paddedKey);
    assert.ok(String((await req('/api/search/issues?keyword=空白付き日付&format=csv')).data).includes('2031/05/05'));
    assert.equal((await patch(paddedKey, { due_time: '18:30' })).data.issue.due_date, '2031-05-05');
    assert.deepEqual(times(paddedKey).slice(2), ['2031-05-05', '18:30']);
  });

  it('sorts same-day times in both directions and round-trips distinct times via CSV and JSON', async () => {
    const { req, create, one, sqlite, times } = await workspace();
    const pid = one("SELECT id FROM projects WHERE project_key = 'TASK'").id;
    const appendedProjCsv = await req('/api/projects/TASK/import/csv', 'POST', {
      csv: 'キー,種別,件名,詳細,状態,優先度,担当者,カテゴリー,マイルストーン,開始日,期限日,予定時間,実績時間,登録日,更新日,親課題,完了理由\n,,末尾列継承,,,,,,,2026-12-01,2026-12-02,,,,,TASK-1,対応済み',
    });
    assert.equal(appendedProjCsv.status, 201);
    const inherited = one("SELECT parent_issue_id, resolution_id FROM issues WHERE summary = '末尾列継承'");
    assert.deepEqual([inherited.parent_issue_id, inherited.resolution_id], [one("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id, 0]);

    sqlite.exec(
      `INSERT INTO custom_fields (project_id, name, field_type, options_json) VALUES (${pid}, '開始時刻', 'text', '[]'), (${pid}, '期限時刻', 'text', '[]'), (${pid}, '期限時刻', 'text', '[]')`
    );
    const byKey: Record<string, string> = {};
    for (const spec of ['なし||', '朝|09:30|09:30', '夕|18:45|18:45']) {
      const [name, s, d] = spec.split('|');
      byKey[
        (
          await create({ summary: `並び${name}`, start_date: '2031-05-05', start_time: s, due_date: '2031-05-05', due_time: d })
        ).data.issue.issue_key
      ] = name;
    }
    const order = (issues: { issue_key: string }[]) => issues.flatMap((i) => byKey[i.issue_key] ?? []);
    assert.deepEqual(order((await req('/api/projects/TASK/issues?sort=due_date&order=asc')).data.issues), ['朝', '夕', 'なし']);
    assert.deepEqual(order((await req('/api/projects/TASK/issues?sort=due_date&order=desc')).data.issues), ['夕', '朝', 'なし']);
    assert.deepEqual(order((await req('/api/search/issues?count=100&sort=dueDate&order=desc')).data.issues), ['夕', '朝', 'なし']);
    assert.deepEqual(order((await req('/api/search/issues?count=100&sort=startDate&order=asc')).data.issues), ['なし', '朝', '夕']);

    await create({ summary: '往復専用', start_date: '2031-06-01', start_time: '08:15', due_date: '2031-06-02', due_time: '19:45' });
    const csv = await req(`/api/search/issues?projectId=${pid}&keyword=往復専用&format=csv`);
    assert.ok(String(csv.data).includes('Start Time') && String(csv.data).includes('Due Time'));
    const csvImp = await req('/api/projects/TASK/import/csv', 'POST', { csv: csv.data });
    assert.deepEqual([csvImp.status, csvImp.data.imported, csvImp.data.warnings], [201, 1, []]);
    const copy = one("SELECT start_time, due_time, custom_fields_json FROM issues WHERE summary = '往復専用' ORDER BY id DESC");
    assert.deepEqual([copy.start_time, copy.due_time, copy.custom_fields_json], ['08:15', '19:45', '{}']);
    const edgeCsv = await req('/api/projects/TASK/import/csv', 'POST', {
      csv: '件名,期限日,期限時刻,期限時刻,Due Time\n重複,2026-12-12,勤務帯,09:00,\n秒不正,2026-12-12,,,09:30:99\n日付なし,,,,09:00\n暦日不正,2026-02-30,,,09:00',
    });
    assert.equal(edgeCsv.data.warnings.length, 3);
    assert.equal(one("SELECT due_time FROM issues WHERE summary = '重複'").due_time, '');
    assert.deepEqual(times(one("SELECT issue_key FROM issues WHERE summary = '暦日不正'").issue_key as string).slice(2), ['', '']);

    sqlite.exec(
      `INSERT INTO custom_fields (project_id, name, field_type, options_json) VALUES
        (${pid}, '期限日', 'text', '[]'),
        (${pid}, '期限日', 'text', '[]'),
        (${pid}, '親課題', 'text', '[]'),
        (${pid}, '完了理由', 'text', '[]'),
        (${pid}, '登録日', 'text', '[]')`
    );
    const cfByName = (name: string) =>
      (
        sqlite.prepare('SELECT id FROM custom_fields WHERE project_id = ? AND name = ? ORDER BY display_order, id').all(pid, name) as {
          id: number;
        }[]
      ).map((r) => r.id);
    const [dueCf1, dueCf2] = cfByName('期限日');
    const [parentCf] = cfByName('親課題');
    const [resCf] = cfByName('完了理由');
    const [createdCf] = cfByName('登録日');
    const [startTimeCf] = cfByName('開始時刻');
    await create({
      summary: '属性衝突往復',
      start_date: '2026-12-11',
      start_time: '08:15',
      due_date: '2026-12-12',
      due_time: '14:20',
      custom_fields: {
        [dueCf1]: 'A',
        [dueCf2]: 'B',
        [parentCf]: 'TASK-1',
        [resCf]: '見送り',
        [createdCf]: 'custom-created',
        [startTimeCf]: '早朝',
      },
    });
    const projCsv = await req('/api/projects/TASK/issues?keyword=属性衝突往復&format=csv');
    const projImp = await req('/api/projects/TASK/import/csv', 'POST', { csv: projCsv.data });
    assert.equal(projImp.status, 201);
    const importedRow = one(
      "SELECT start_time, due_date, due_time, parent_issue_id, resolution_id, created_at, custom_fields_json FROM issues WHERE summary = '属性衝突往復' ORDER BY id DESC"
    );
    assert.deepEqual([importedRow.start_time, importedRow.due_date, importedRow.due_time], ['08:15', '2026-12-12', '14:20']);
    assert.deepEqual([importedRow.parent_issue_id, importedRow.resolution_id], [null, null]);
    assert.notEqual(importedRow.created_at, 'custom-created');
    assert.deepEqual(JSON.parse(String(importedRow.custom_fields_json)), {
      [dueCf1]: 'A',
      [dueCf2]: 'B',
      [parentCf]: 'TASK-1',
      [resCf]: '見送り',
      [createdCf]: 'custom-created',
      [startTimeCf]: '早朝',
    });

    const exp = await req('/api/projects/TASK/export/json');
    exp.data.issues.push({
      key_id: 999,
      summary: '不正時刻',
      start_date: '2026-02-30',
      start_time: '09:00',
      due_date: '2026-12-12',
      due_time: 'bad',
    });
    const jsonImp = await req('/api/migration/json/import', 'POST', exp.data);
    const rows = sqlite
      .prepare(
        "SELECT DISTINCT summary, start_time, due_time FROM issues WHERE project_id = ? AND summary IN ('往復専用', '不正時刻') ORDER BY summary"
      )
      .all(jsonImp.data.project.id) as Record<string, string>[];
    assert.deepEqual(
      rows.map((r) => `${r.summary}|${r.start_time}|${r.due_time}`),
      ['不正時刻||', '往復専用|08:15|19:45']
    );
  });

  it('formats ICS summaries, dashboard/gantt data, and client view dates with times', async () => {
    const { req, create, one } = await workspace();
    const { formatDateWithTime } = (await import(apiPath)) as { formatDateWithTime: (d: unknown, t: unknown) => string };
    const me = one("SELECT id FROM users WHERE user_id = 'admin'");
    const timed = (await create({ summary: '時刻あり', assignee_id: me.id, due_date: '2026-12-12', due_time: '18:00' })).data.issue;
    await create({ summary: '時刻なし', assignee_id: me.id, due_date: '2026-12-13' });

    const ics = String((await req('/api/dashboard/calendar.ics')).data).split('\r\n');
    assert.ok(ics.includes(`SUMMARY:[${timed.issue_key}] 時刻あり（期限 18:00）`) && ics.some((l) => l.endsWith('] 時刻なし')));
    const dash = (await req('/api/dashboard')).data.myIssues.find((i: { issue_key: string }) => i.issue_key === timed.issue_key);
    const gantt = (await req('/api/gantt?projects=TASK')).data.issues.find((i: { issue_key: string }) => i.issue_key === timed.issue_key);
    assert.deepEqual([dash.due_time, gantt.due_time], ['18:00', '18:00']);
    assert.equal(formatDateWithTime('2026-12-12', '18:00'), '2026/12/12 18:00');
    assert.deepEqual([formatDateWithTime('2026-12-12', ''), formatDateWithTime('', '18:00')], ['2026/12/12', '']);
  });
});
