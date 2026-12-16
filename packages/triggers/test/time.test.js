import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localDay, nextRun, parseWhen } from '../src/time.js';

const LA = 'America/Los_Angeles';
const next = (rule, after, anchor) => new Date(nextRun(parseWhen(rule), LA, Date.parse(after), anchor && Date.parse(anchor))).toISOString();

test('parses the Spindle schedule forms and rejects invalid times and weekdays', () => {
  assert.deepEqual(parseWhen('weekly Monday 17:05'), { kind: 'weekly', day: 1, h: 17, m: 5 });
  assert.deepEqual(parseWhen(' Weekdays  8:30 '), { kind: 'weekdays', h: 8, m: 30 });
  assert.deepEqual(parseWhen('every day 09:00'), { kind: 'daily', h: 9, m: 0 });
  assert.deepEqual(parseWhen('every 6h'), { kind: 'every', hours: 6 });
  for (const invalid of ['daily 25:00', 'every 0h', 'every 30h', 'weekly xyz 09:00', 'weekly mondayx 09:00']) {
    assert.throws(() => parseWhen(invalid), RangeError);
  }
});

test('calendar rules use local time while hourly rules use elapsed time', () => {
  const friday = '2026-12-11T18:00:00Z';
  assert.equal(next('daily 09:00', friday), '2026-12-12T17:00:00.000Z');
  assert.equal(next('weekdays 09:00', friday), '2026-12-14T17:00:00.000Z');
  assert.equal(next('weekly fri 11:00', friday), '2026-12-11T19:00:00.000Z');
  assert.equal(next('daily 09:00', '2027-03-14T18:00:00Z'), '2027-03-15T16:00:00.000Z');
  assert.equal(next('every 6h', '2027-03-14T10:00:00Z', '2027-03-14T05:00:00Z'), '2027-03-14T11:00:00.000Z');
});

test('spring gaps shift forward by the gap and fall overlaps fire only once', () => {
  assert.equal(next('daily 02:30', '2027-03-14T08:00:00Z'), '2027-03-14T10:30:00.000Z');
  assert.equal(next('daily 02:30', '2027-03-14T10:30:00Z'), '2027-03-15T09:30:00.000Z');
  assert.equal(next('daily 01:30', '2027-11-07T07:00:00Z'), '2027-11-07T08:30:00.000Z');
  assert.equal(next('daily 01:30', '2027-11-07T08:30:00Z'), '2027-11-08T09:30:00.000Z');
  const reset = Date.parse('2027-11-08T08:00:00Z');
  assert.deepEqual(localDay(LA, Date.parse('2027-11-07T08:30:00Z')), { date: '2027-11-07', reset });
});
