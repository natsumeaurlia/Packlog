import * as v from 'valibot';

export type TimeField = 'start_time' | 'due_time';
type Checked<T> = { error: { code: 'INVALID_TIME' | 'TIME_WITHOUT_DATE'; message: string }; value?: undefined } | { error: null; value: T };

export const DATE_TIME_PAIRS = [
  { date: 'start_date', time: 'start_time', label: '開始' },
  { date: 'due_date', time: 'due_time', label: '期限' },
] as const;

export const CSV_TIME_COLUMNS = { startTime: ['開始時刻', 'Start Time', 'start_time'], dueTime: ['期限時刻', 'Due Time', 'due_time'] };

/** Orders due times within a date so empty due times sort last regardless of direction. */
export const dueTimeOrderSql = (dir: 'ASC' | 'DESC') => `(i.due_time = '') ASC, i.due_time ${dir}`;

function isCalendarDate(raw: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (year === 0) return false;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

const DateSchema = v.pipe(v.string(), v.trim(), v.regex(/^\d{4}-\d{2}-\d{2}$/), v.check(isCalendarDate));
const TimeSchema = v.pipe(v.string(), v.regex(/^([01]\d|2[0-3]):[0-5]\d$/));
const ClearOrTime = v.union([v.literal(''), v.null(), TimeSchema]);

export const normalizeIssueDate = (raw: unknown): string => (typeof raw === 'string' ? raw.trim() : '');
export const isIssueDate = (raw: unknown): raw is string => v.is(DateSchema, raw);
export const isTimeOfDay = (value: unknown): value is string => v.is(TimeSchema, value);

/** Resolves `start_time`/`due_time` changes, rejecting invalid times or times without a valid date. */
export function resolveTimes(
  current: Partial<Record<'start_date' | 'due_date' | TimeField, unknown>>,
  body: Record<string, unknown>
): Checked<Partial<Record<TimeField, string>>> {
  const changes: Partial<Record<TimeField, string>> = {};
  for (const { date, time, label } of DATE_TIME_PAIRS) {
    if (body[date] === undefined && body[time] === undefined) continue;
    const parsed = body[time] === undefined ? undefined : v.safeParse(ClearOrTime, body[time]);
    if (parsed && !parsed.success)
      return { error: { code: 'INVALID_TIME', message: '時刻は HH:MM の形式で入力してください（例: 09:30）' } };
    const nextTime = parsed ? (parsed.output ?? '') : undefined;
    const nextDate = body[date] !== undefined ? body[date] : current[date];
    if (!isIssueDate(nextDate)) {
      const emptyDate = !normalizeIssueDate(nextDate);
      const resultingTime = emptyDate ? nextTime : (nextTime ?? (isTimeOfDay(current[time]) ? current[time] : undefined));
      if (resultingTime) return { error: { code: 'TIME_WITHOUT_DATE', message: `${label}時刻を付けるには${label}日を入力してください` } };
      if (emptyDate || nextTime !== undefined) changes[time] = '';
    } else if (nextTime !== undefined) changes[time] = nextTime;
  }
  return { error: null, value: changes };
}
