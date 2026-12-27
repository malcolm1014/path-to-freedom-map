#!/usr/bin/env node
/* node scripts/test-bus-next.js — checks bus-next.js on fixtures and on the
   real bus-data.js. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const B = require('../bus-next.js');

const svc = over => ({ monday: false, tuesday: false, wednesday: false, thursday: false, friday: false,
  saturday: false, sunday: false, startDate: null, endDate: null, addedDates: [], removedDates: [], ...over });
const week = svc({ monday: true, tuesday: true, wednesday: true, thursday: true, friday: true,
  startDate: '20260101', endDate: '20271231', removedDates: ['20261225'] });
const byDate = svc({ addedDates: ['20261219'] });
const data = {
  stringPool: ['trip', 'wk', 'Downtown', 'dated'],
  services: { wk: week, dated: byDate },
  stops: {},
};
const stop = { id: 's', lat: 28.5, lon: -82.4, routes: [{ routeId: 'r', arrivals: [[0, 1, 2, 480], [0, 1, 2, 540], [0, 1, 2, 600], [0, 1, 2, 1450]] }] };

// Timezone: 2026-12-19 03:30 UTC is still Dec 18, 10:30pm in Florida.
assert.deepStrictEqual(B.nowInZone(new Date('2026-12-19T03:30:00Z'), 'America/New_York'), { ymd: '20261218', minutes: 1350 });
assert.strictEqual(B.addDays('20261231', 1), '20270101');

assert.ok(B.serviceRuns(week, '20261218'));
assert.ok(!B.serviceRuns(week, '20261219'), 'Saturday');
assert.ok(!B.serviceRuns(week, '20261225'), 'holiday removal');
assert.ok(B.serviceRuns(byDate, '20261219'));
assert.ok(B.serviceOnDays(byDate, ['saturday'], '20261201'), 'date-only service in popup timetable');
assert.ok(!B.serviceOnDays(byDate, ['saturday'], '20261220'), 'past dates ignored');

// Friday 8:30 -> 9:00 is next.
assert.strictEqual(B.nextDepartures(data, stop, { ymd: '20261218', minutes: 510 }, 1)[0].wait, 30);
// Just after midnight Saturday: Friday's 24:10 trip is still coming.
assert.strictEqual(B.nextDepartures(data, stop, { ymd: '20261219', minutes: 5 }, 1)[0].wait, 5);
// Saturday midday, no weekend service: next is Monday 8:00.
assert.strictEqual(B.nextDepartures(data, stop, { ymd: '20261219', minutes: 720 }, 1)[0].wait, 2 * 1440 + 480 - 720);

assert.strictEqual(B.advise(30, 10).state, 'relax');
assert.strictEqual(B.advise(30, 10).leaveIn, 17);
assert.strictEqual(B.advise(16, 10).state, 'soon');
assert.strictEqual(B.advise(12, 10).state, 'now');
assert.strictEqual(B.advise(8, 10).state, 'miss');
assert.deepStrictEqual(B.dayPattern(data, stop, '20261218'), { first: 480, last: 1450, count: 4, firstEstimated: false, lastEstimated: false, gap: 60 });
assert.strictEqual(B.dayPattern(data, stop, '20261219'), null);

// Real data.
const src = fs.readFileSync(path.join(__dirname, '..', 'bus-data.js'), 'utf8');
const real = JSON.parse(src.slice(src.indexOf('const BUS_DATA = ') + 17).trim().replace(/;$/, ''));
assert.strictEqual(B.nearby(real, { lat: 25.76, lng: -80.19 }), null, 'Miami is not covered');
const monday = { ymd: '20261221', minutes: 600 };
for (const [name, loc] of [['Brooksville', { lat: 28.555, lng: -82.388 }], ['New Port Richey', { lat: 28.244, lng: -82.719 }]]) {
  const found = B.nearby(real, loc);
  assert.ok(found && found.timed.length, name);
  const { stop: s, miles } = found.timed[0];
  const next = B.nextDepartures(real, s, monday, 3);
  assert.ok(next.length, name + ' has departures');
  console.log(name, '->', s.name, miles.toFixed(2) + 'mi', next.map(d => `${d.route.shortName || d.route.longName}+${d.wait}m`).join(' '));
}
assert.ok(Object.values(real.stops).some(s => !s.routes.length), 'feed has unserved stops');
for (const s of Object.values(real.stops).filter(s => !s.routes.length)) {
  assert.ok(B.nearby(real, { lat: s.lat, lng: s.lon }).closest.stop.routes.length, 'never offer a stop with no bus');
}
const two = { ...stop, routes: [stop.routes[0], { routeId: 'q', arrivals: [[0, 1, 2, 485]] }] };
assert.strictEqual(B.dayPattern(data, two, '20261218').gap, null, 'no gap across routes');
assert.strictEqual(B.advise(20, 10, true).leaveIn, 2, 'bigger buffer for estimates');

// Estimated times: nearly every Hernando stop with a bus now has some, and
// along any one trip they never run backwards.
const served = Object.values(real.stops).filter(s => s.agencyId === 'hernando' && s.routes.length);
assert.ok(served.every(s => s.routes.some(r => r.arrivals.length)), 'every served Hernando stop has times');
assert.ok(served.some(s => s.routes.some(r => r.arrivals.some(a => a[4] === 1))));
assert.ok(served.some(s => s.routes.some(r => r.arrivals.some(a => a[4] === undefined))), 'published times stay unmarked');
assert.ok(served.every(s => s.routes.every(r => r.arrivals.every(a => Number.isFinite(a[3])))));
// Alerts: only when it is nearly time to leave, one key per bus.
const near = { stringPool: data.stringPool, services: data.services, stops: { s: stop } };
const here = { lat: 28.5, lng: -82.4 };
const due = m => B.dueAlert(near, here, { ymd: '20261218', minutes: m });
assert.strictEqual(due(500), null, '40 minutes early: quiet');
assert.strictEqual(due(532).advice.state, 'soon');
assert.strictEqual(due(538).advice.state, 'now');
assert.strictEqual(due(532).key, due(538).key);
assert.strictEqual(B.dueAlert(near, { lat: 28.52, lng: -82.4 }, { ymd: '20261218', minutes: 500 }), null, 'stop too far to alert');
const sent = new Map();
assert.ok(B.isNewAlert(sent, due(532)));
assert.ok(!B.isNewAlert(sent, due(538)), 'same bus stays quiet');
assert.ok(B.isNewAlert(sent, due(592)), 'the next hour alerts again');
// The 3-minute buzz, and where the bus goes.
const coming = m => B.arriving(near, here, { ymd: '20261218', minutes: m });
assert.strictEqual(coming(536).length, 0, '4 minutes out: not yet');
assert.strictEqual(coming(537).length, 1);
assert.strictEqual(coming(537)[0].dep.wait, 3);
const bville = B.nearby(real, { lat: 28.555, lng: -82.388 }).timed[0].stop;
const first = B.nextDepartures(real, bville, monday, 1)[0];
const ahead = B.tripAhead(real, first, bville.id);
assert.ok(ahead.length > 3 && ahead.every(s => s.minutes >= first.minutes));
assert.strictEqual(B.highlights(ahead).length, 4);
assert.strictEqual(B.highlights(ahead)[3], ahead[ahead.length - 1], 'ends at the last stop');
// No departure may be a trip ending where the rider stands.
for (const s of Object.values(real.stops)) {
  for (const d of B.departuresOn(real, s, monday.ymd)) {
    assert.ok(B.tripAhead(real, d, s.id).length, 'bus goes somewhere from ' + s.name);
  }
}
// Real moments for the server, including across the March clock change.
for (const start of ['2026-12-21T06:00:00-05:00', '2027-03-12T12:00:00-05:00']) {
  const list = B.upcoming(real, bville, new Date(start));
  assert.ok(list.length > 20 && list.length <= 120);
  for (const { dep, at } of list) assert.strictEqual(B.nowInZone(new Date(at * 1000), real.agencyTimezone).minutes, dep.minutes % 1440);
}
assert.deepStrictEqual([B.leadMinutes(0), B.leadMinutes(10), B.leadMinutes(10, true)], [3, 13, 18], 'closed-app buzz leaves time to walk');
// Live buses: distance, direction, one buzz per line crossed per visit.
{
  const live = { ...near, stops: { s: { ...stop, routes: [{ ...stop.routes[0] }] } } };
  const track = new Map();
  let ms = 0;
  // mi miles north of the rider; one call is one 20-second poll
  const poll = (mi, id = 'r') => B.liveNear(live, here, [{ agencyId: 'x', busId: '1', lat: 28.5 + mi / 69.1, lon: -82.4 }],
    () => (id ? { id } : null), track, ms += 20000)[0];
  assert.strictEqual(poll(0.9).buzz, null, 'first sight: direction unknown, quiet');
  assert.strictEqual(poll(2).trend, 'away');
  let x = poll(1.2);
  assert.strictEqual(x.trend, 'closer'); assert.strictEqual(x.buzz, null);
  assert.ok(Math.abs(x.miles - 1.2) < 0.01); assert.strictEqual(x.eta, 5);
  assert.strictEqual(poll(0.95).buzz, 'area');
  assert.strictEqual(poll(0.6).buzz, null, 'once per line');
  assert.strictEqual(poll(0.2).buzz, 'here');
  assert.strictEqual(poll(0.1).buzz, null);
  x = poll(0.6); assert.strictEqual(x.trend, 'away'); assert.strictEqual(x.eta, null); assert.strictEqual(x.buzz, null);
  assert.strictEqual(poll(0.2).buzz, null, 'circling nearby stays quiet');
  poll(1.6); assert.strictEqual(poll(0.9).buzz, 'area', 'next visit buzzes again');
  for (let i = 0; i < 10; i++) x = poll(0.9);
  assert.strictEqual(x.trend, 'still', 'parked bus');
  assert.strictEqual(poll(0.5, 'other'), undefined, 'route that does not stop nearby');
  assert.strictEqual(poll(0.5, null), undefined, 'unmatched bus');
  assert.deepStrictEqual(B.liveNear(live, { lat: 28.6, lng: -82.4 }, [{ agencyId: 'x', busId: '1', lat: 28.6, lon: -82.4 }],
    () => ({ id: 'r' }), new Map(), 0), [], 'no stop within a walk');
}
// Holidays missing from the feeds (runs last: it changes `real`).
{
  const running = (agency, ymd) => Object.entries(real.services).filter(([id, s]) => id.startsWith(agency) && B.serviceRuns(s, ymd)).map(([id]) => id).join();
  const normal = { thu: running('pasco', '20270107'), sat: running('pasco', '20270109'), hernando: running('hernando', '20261231') };
  const weekday = () => Object.values(real.services).map(s => B.serviceOnDays(s, ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], '20261224')).join();
  const before = weekday();
  B.applyHolidays(real);
  for (const ymd of ['20261224', '20261225', '20270101']) assert.strictEqual(running('hernando', ymd), '', 'TheBus closed ' + ymd);
  for (const ymd of ['20261225', '20270101']) assert.strictEqual(running('pasco', ymd), '', 'GoPasco closed ' + ymd);
  for (const ymd of ['20270531', '20270704', '20270906', '20271125', '20271225', '20280101']) for (const a of ['hernando', 'pasco']) assert.strictEqual(running(a, ymd), '', a + ' closed ' + ymd);
  assert.strictEqual(running('hernando', '20270118'), '', 'TheBus closed on MLK Day');
  assert.strictEqual(running('hernando', '20271224'), '', 'TheBus closed on Christmas Eve');
  for (const ymd of ['20270118', '20270705', '20271111', '20271126']) assert.notStrictEqual(running('pasco', ymd), '', 'GoPasco runs ' + ymd);
  for (const ymd of ['20271224', '20271231']) assert.strictEqual(running('pasco', ymd), normal.sat, 'Saturday schedule ' + ymd);
  for (const ymd of ['20261227', '20270103']) assert.strictEqual(running('hernando', ymd), '', 'TheBus never runs on Sunday ' + ymd);
  assert.notStrictEqual(running('hernando', '20261226'), '', 'but does on Saturday');
  assert.notStrictEqual(normal.thu, normal.sat);
  for (const ymd of ['20261224', '20261231']) assert.strictEqual(running('pasco', ymd), normal.sat, 'Saturday schedule ' + ymd);
  assert.strictEqual(running('pasco', '20270107'), normal.thu);
  assert.strictEqual(running('hernando', '20261231'), normal.hernando);
  assert.strictEqual(weekday(), before, 'weekday timetables unchanged');
}
console.log('bus-next: all checks passed');
