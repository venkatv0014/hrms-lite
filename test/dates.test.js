import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addMonths,
  currentMonth,
  dateLabel,
  dayOfWeek,
  daysInMonth,
  isWeeklyOff,
  isValidIsoDate,
  isValidMonth,
  lastMonths,
  monthDates,
  monthLabel,
  monthOf,
  shortDateLabel,
  todayIso,
  weekdayShort,
} from '../src/lib/dates.js';

test('isValidIsoDate rejects impossible and malformed dates', () => {
  assert.equal(isValidIsoDate('2026-11-12'), true);
  assert.equal(isValidIsoDate('2024-02-29'), true, 'leap day');

  for (const bad of [
    '2026-02-29',
    '2026-13-01',
    '2026-00-10',
    '2026-11-31',
    '2026-11-0',
    '12-11-2026',
    '2026/11/12',
    '',
    null,
    undefined,
    20261112,
  ]) {
    assert.equal(isValidIsoDate(bad), false, `${bad}`);
  }
});

test('isValidMonth accepts only YYYY-MM', () => {
  assert.equal(isValidMonth('2026-01'), true);
  assert.equal(isValidMonth('2026-12'), true);
  assert.equal(isValidMonth('2026-00'), false);
  assert.equal(isValidMonth('2026-13'), false);
  assert.equal(isValidMonth('2026-1'), false);
  assert.equal(isValidMonth('2026-11-01'), false);
  assert.equal(isValidMonth(''), false);
});

test('todayIso and currentMonth use the local clock', () => {
  const sample = new Date(2026, 10, 12, 23, 30, 0);
  assert.equal(todayIso(sample), '2026-11-12');
  assert.equal(currentMonth(sample), '2026-11');
  assert.match(todayIso(), /^\d{4}-\d{2}-\d{2}$/);
});

test('monthOf, daysInMonth and monthDates', () => {
  assert.equal(monthOf('2026-11-12'), '2026-11');
  assert.equal(daysInMonth('2026-11'), 30);
  assert.equal(daysInMonth('2026-02'), 28);
  assert.equal(daysInMonth('2024-02'), 29);
  assert.equal(daysInMonth('2026-13'), 0);

  const dates = monthDates('2026-11');
  assert.equal(dates.length, 30);
  assert.equal(dates[0], '2026-11-01');
  assert.equal(dates[29], '2026-11-30');
});

test('weekdays are UTC-stable and Sunday is 0', () => {
  assert.equal(dayOfWeek('2026-11-01'), 0, 'Sunday');
  assert.equal(dayOfWeek('2026-11-02'), 1, 'Monday');
  assert.equal(dayOfWeek('2026-11-12'), 4, 'Thursday');
  assert.equal(dayOfWeek('2026-11-31'), -1, 'invalid date');
  assert.equal(weekdayShort('2026-11-12'), 'Thu');
  assert.equal(isWeeklyOff('2026-11-08', 0), true);
  assert.equal(isWeeklyOff('2026-11-08', 1), false);
});

test('labels are human readable', () => {
  assert.equal(monthLabel('2026-11'), 'November 2026');
  assert.equal(monthLabel('2026-13'), '');
  assert.equal(dateLabel('2026-11-12'), 'Thu, 12 November 2026');
  assert.equal(dateLabel('bad'), '');
  assert.equal(shortDateLabel('2026-11-12'), '12-Nov-2026');
  assert.equal(shortDateLabel('2026-04-30T10:00:00Z'), '30-Apr-2026');
  assert.equal(shortDateLabel('bad'), '');
});

test('addMonths rolls over years in both directions', () => {
  assert.equal(addMonths('2026-11', 1), '2026-12');
  assert.equal(addMonths('2026-12', 1), '2027-01');
  assert.equal(addMonths('2026-01', -1), '2025-12');
  assert.equal(addMonths('bad', 1), '');
  assert.deepEqual(lastMonths(3, new Date(2026, 1, 10)), ['2025-12', '2026-01', '2026-02']);
});
