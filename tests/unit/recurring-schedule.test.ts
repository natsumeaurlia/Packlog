import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import {
  advanceNextRunAt,
  computeDueDate,
  computeNextRunAt,
  isValidTimeZone,
  renderRecurringTemplate,
  runDueRecurringIssues,
} from '../../server/recurring.ts';
import type { RecurringScheduleSpec } from '../../server/recurring.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';

describe('recurring issue schedule calculation', () => {
  it('computes daily schedules across Asia/Tokyo and UTC boundaries', () => {
    const daily9: RecurringScheduleSpec = {
      frequency: 'daily',
      interval_value: 1,
      day_of_week: null,
      day_of_month: null,
      run_hour: 9,
      timezone: 'Asia/Tokyo',
    };
    // 2026-04-10 08:30 JST is 2026-04-09 23:30 UTC -> same local day 09:00 JST (2026-04-10 00:00 UTC)
    assert.equal(computeNextRunAt(daily9, new Date('2026-04-09T23:30:00Z')), '2026-04-10 00:00:00');
    // At exact 09:00 JST -> advances strictly to tomorrow 09:00 JST
    assert.equal(computeNextRunAt(daily9, new Date('2026-04-10T00:00:00Z')), '2026-04-11 00:00:00');
    // Multi-day interval: every 3 days after 09:00 JST
    assert.equal(computeNextRunAt({ ...daily9, interval_value: 3 }, new Date('2026-04-10T00:00:00Z')), '2026-04-13 00:00:00');

    // Midnight JST (00:00 JST = 15:00 UTC of the previous UTC calendar date)
    const midnightJst: RecurringScheduleSpec = { ...daily9, run_hour: 0 };
    assert.equal(computeNextRunAt(midnightJst, new Date('2026-04-09T14:59:59Z')), '2026-04-09 15:00:00');
    assert.equal(computeNextRunAt(midnightJst, new Date('2026-04-09T15:00:00Z')), '2026-04-10 15:00:00');
  });

  it('computes weekly schedules including weekday wrapping, intervals, and JST/UTC date crossover', () => {
    const weeklyMon: RecurringScheduleSpec = {
      frequency: 'weekly',
      interval_value: 1,
      day_of_week: 1, // Monday
      day_of_month: null,
      run_hour: 9,
      timezone: 'Asia/Tokyo',
    };
    // 2026-04-06 is Monday. 08:00 JST -> same day 09:00 JST
    assert.equal(computeNextRunAt(weeklyMon, new Date('2026-04-05T23:00:00Z')), '2026-04-06 00:00:00');
    // At 09:00 JST Monday -> next Monday 2026-04-13 09:00 JST
    assert.equal(computeNextRunAt(weeklyMon, new Date('2026-04-06T00:00:00Z')), '2026-04-13 00:00:00');
    // Every 2 weeks on Monday from 2026-04-06 09:00 JST -> 2026-04-20 09:00 JST
    assert.equal(computeNextRunAt({ ...weeklyMon, interval_value: 2 }, new Date('2026-04-06T00:00:00Z')), '2026-04-20 00:00:00');

    // Wednesday 2026-04-08 10:00 JST -> Friday 2026-04-10 09:00 JST
    assert.equal(computeNextRunAt({ ...weeklyMon, day_of_week: 5 }, new Date('2026-04-08T01:00:00Z')), '2026-04-10 00:00:00');
    // Friday 2026-04-10 10:00 JST -> Monday 2026-04-13 09:00 JST
    assert.equal(computeNextRunAt(weeklyMon, new Date('2026-04-10T01:00:00Z')), '2026-04-13 00:00:00');

    // Monday 01:00 JST is Sunday 16:00 UTC: at Sunday 15:30 UTC (Mon 00:30 JST) it triggers 30 min later
    const mon1amJst: RecurringScheduleSpec = { ...weeklyMon, run_hour: 1 };
    assert.equal(computeNextRunAt(mon1amJst, new Date('2026-04-05T15:30:00Z')), '2026-04-05 16:00:00');
  });

  it('clamps monthly schedules on short months (Feb 28/29 and 30-day months) and restores day 31 afterwards', () => {
    const monthEnd: RecurringScheduleSpec = {
      frequency: 'monthly',
      interval_value: 1,
      day_of_week: null,
      day_of_month: 31,
      run_hour: 9,
      timezone: 'Asia/Tokyo',
    };
    // Non-leap year 2026: Jan 31 -> Feb 28 -> Mar 31 -> Apr 30
    assert.equal(computeNextRunAt(monthEnd, new Date('2026-01-31T00:00:00Z')), '2026-02-28 00:00:00');
    assert.equal(computeNextRunAt(monthEnd, new Date('2026-02-28T00:00:00Z')), '2026-03-31 00:00:00');
    assert.equal(computeNextRunAt(monthEnd, new Date('2026-03-31T00:00:00Z')), '2026-04-30 00:00:00');

    // Leap year 2028: Jan 31 -> Feb 29 -> Mar 31
    assert.equal(computeNextRunAt(monthEnd, new Date('2028-01-31T00:00:00Z')), '2028-02-29 00:00:00');
    assert.equal(computeNextRunAt(monthEnd, new Date('2028-02-29T00:00:00Z')), '2028-03-31 00:00:00');

    // Quarterly across year boundary: Dec 15 2026 -> Mar 15 2027
    const quarterly: RecurringScheduleSpec = { ...monthEnd, day_of_month: 15, interval_value: 3 };
    assert.equal(computeNextRunAt(quarterly, new Date('2026-12-15T00:00:00Z')), '2027-03-15 00:00:00');
  });

  it('handles DST transitions in IANA time zones without external libraries', () => {
    const nyDaily: RecurringScheduleSpec = {
      frequency: 'daily',
      interval_value: 1,
      day_of_week: null,
      day_of_month: null,
      run_hour: 9,
      timezone: 'America/New_York',
    };
    // Before spring-forward (2026-03-08): Mar 7 09:00 EST is 14:00 UTC -> next is Mar 8 09:00 EDT (13:00 UTC)
    assert.equal(computeNextRunAt(nyDaily, new Date('2026-03-07T14:00:00Z')), '2026-03-08 13:00:00');
    // Spring-forward gap hour (02:00 does not exist on 2026-03-08 in NY): lands on 07:00 UTC (03:00 EDT)
    const ny2am: RecurringScheduleSpec = { ...nyDaily, run_hour: 2 };
    assert.equal(computeNextRunAt(ny2am, new Date('2026-03-08T06:30:00Z')), '2026-03-08 07:00:00');
    // East of UTC the gap hour lands after the gap too (02:00 does not exist on 2026-03-29 in Berlin): 01:00 UTC (03:00 CEST)
    const berlin2am: RecurringScheduleSpec = { ...ny2am, timezone: 'Europe/Berlin' };
    assert.equal(computeNextRunAt(berlin2am, new Date('2026-03-28T23:30:00Z')), '2026-03-29 01:00:00');
    // The gap day still runs once the hour before the gap has passed (2026-10-04 in Sydney): 16:00 UTC (03:00 AEDT)
    const sydney2am: RecurringScheduleSpec = { ...ny2am, timezone: 'Australia/Sydney' };
    assert.equal(computeNextRunAt(sydney2am, new Date('2026-10-03T15:30:00Z')), '2026-10-03 16:00:00');
  });

  it('preserves cadence in advanceNextRunAt when a tick runs slightly after the nominal slot', () => {
    const biweeklyMon: RecurringScheduleSpec = {
      frequency: 'weekly',
      interval_value: 2,
      day_of_week: 1,
      day_of_month: null,
      run_hour: 9,
      timezone: 'Asia/Tokyo',
    };
    // Nominal slot was Mon 2026-04-06 09:00 JST (00:00 UTC), tick ran Tue 2026-04-07 09:00 JST
    assert.equal(advanceNextRunAt(biweeklyMon, '2026-04-06 00:00:00', new Date('2026-04-07T00:00:00Z')), '2026-04-20 00:00:00');
  });

  it('validates IANA time zones cleanly', () => {
    assert.equal(isValidTimeZone('Asia/Tokyo'), true);
    assert.equal(isValidTimeZone('UTC'), true);
    assert.equal(isValidTimeZone('America/New_York'), true);
    assert.equal(isValidTimeZone('Invalid/Zone'), false);
    assert.equal(isValidTimeZone(''), false);
  });
});

describe('recurring template rendering and due dates', () => {
  it('expands all template tokens in the rule time zone', () => {
    // 2026-04-10 16:30 UTC is 2026-04-11 01:30 JST (Saturday) vs 2026-04-10 (Friday) in UTC
    const instant = new Date('2026-04-10T16:30:00Z');
    const tpl = '[定例] {{date}} ({{year}}年{{month}}月{{day}}日 {{weekday}}曜) {{unknown}}';

    assert.equal(renderRecurringTemplate(tpl, instant, 'Asia/Tokyo'), '[定例] 2026-04-11 (2026年04月11日 土曜) {{unknown}}');
    assert.equal(renderRecurringTemplate(tpl, instant, 'UTC'), '[定例] 2026-04-10 (2026年04月10日 金曜) {{unknown}}');
    // Spaced tokens also expand cleanly
    assert.equal(renderRecurringTemplate('{{ date }} {{ weekday }}', instant, 'Asia/Tokyo'), '2026-04-11 土');
  });

  it('computes due_date from run date in the rule time zone plus offset days', () => {
    const instant = new Date('2026-04-10T16:30:00Z'); // 2026-04-11 in Asia/Tokyo
    assert.equal(computeDueDate(instant, 'Asia/Tokyo', 0), '2026-04-11');
    assert.equal(computeDueDate(instant, 'Asia/Tokyo', 5), '2026-04-16');
    assert.equal(computeDueDate(instant, 'UTC', 0), '2026-04-10');
    // Crossing year end
    assert.equal(computeDueDate(new Date('2026-12-30T00:00:00Z'), 'Asia/Tokyo', 4), '2027-01-03');
  });
});

describe('recurring runner idempotency', () => {
  it('never double-creates an issue on repeated or concurrent cron invocations', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const project = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number };
    const admin = sqlite.prepare("SELECT id FROM users WHERE user_id = 'admin'").get() as { id: number };

    sqlite
      .prepare(
        `INSERT INTO recurring_issues (
          project_id, name, summary_template, description_template,
          frequency, interval_value, run_hour, timezone, active, next_run_at, created_by
        ) VALUES (?, '日次チェック', '[日次] {{date}} 確認', '確認事項', 'daily', 1, 9, 'Asia/Tokyo', 1, '2026-04-10 00:00:00', ?)`
      )
      .run(project.id, admin.id);

    const beforeCount = (sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n;
    const now = new Date('2026-04-10T00:00:00Z');

    // First run creates 1 issue; immediate second run creates 0.
    const first = await runDueRecurringIssues(DB, now);
    const second = await runDueRecurringIssues(DB, now);
    assert.equal(first.created, 1);
    assert.equal(second.created, 0);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n, beforeCount + 1);

    // Simulate two concurrent invocations that both SELECT the same due row before either UPDATEs.
    sqlite.prepare("UPDATE recurring_issues SET next_run_at = '2026-04-11 00:00:00' WHERE name = '日次チェック'").run();

    let selectCount = 0;
    let releaseSelects!: () => void;
    const bothSelected = new Promise<void>((resolve) => {
      releaseSelects = resolve;
    });

    const racingDb = {
      prepare(sql: string) {
        const stmt = DB.prepare(sql);
        if (!sql.includes('FROM recurring_issues r')) return stmt;
        const wrap = (current: D1PreparedStatement): D1PreparedStatement =>
          ({
            bind(...params: unknown[]) {
              return wrap(current.bind(...params));
            },
            async all<T = Record<string, unknown>>() {
              const res = await current.all<T>();
              selectCount += 1;
              if (selectCount === 2) releaseSelects();
              await bothSelected;
              return res;
            },
          }) as unknown as D1PreparedStatement;
        return wrap(stmt);
      },
      batch: DB.batch.bind(DB),
    } as unknown as D1Database;

    const raceNow = new Date('2026-04-11T00:00:00Z');
    const [r1, r2] = await Promise.all([runDueRecurringIssues(racingDb, raceNow), runDueRecurringIssues(racingDb, raceNow)]);
    assert.equal(r1.created + r2.created, 1);
    assert.equal(r1.skipped + r2.skipped, 1);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n, beforeCount + 2);
  });
});
