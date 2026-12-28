import test from 'node:test';
import assert from 'node:assert/strict';
import { localDate, localTime, toUtc } from '../../shared/time-zone.mjs';

test('winter 09:00 in Israel is 07:00 UTC', () => assert.equal(toUtc('2027-01-04', '09:00'), '2027-01-04T07:00:00.000Z'));
test('summer 09:00 in Israel is 06:00 UTC', () => assert.equal(toUtc('2027-07-05', '09:00'), '2027-07-05T06:00:00.000Z'));
test('round trips use Israel rather than the host timezone', () => {
  for (const zone of ['America/New_York', 'Asia/Tokyo', 'UTC']) {
    process.env.TZ = zone;
    const instant = toUtc('2027-01-04', '16:30');
    assert.equal(localDate(instant), '2027-01-04'); assert.equal(localTime(instant), '16:30');
  }
});
test('rejects nonexistent spring clock hour', () => assert.throws(() => toUtc('2026-03-27', '02:30'), RangeError));
test('rejects ambiguous autumn clock hour', () => assert.throws(() => toUtc('2026-10-25', '01:30'), RangeError));
test('rejects invalid calendar dates and wall-clock times', () => {
  for (const [date, time] of [['2027-02-30', '09:00'], ['2027-01-01', '25:00'], ['2027-01-01', '09:75']]) assert.throws(() => toUtc(date, time), RangeError);
});
