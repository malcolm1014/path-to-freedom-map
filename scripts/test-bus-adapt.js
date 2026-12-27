#!/usr/bin/env node
/* node scripts/test-bus-adapt.js — drives simulated buses along real Pasco
   trips and checks the matcher finds the trip and the delay, or stays quiet. */
const assert = require('assert'), fs = require('fs'), path = require('path');
const B = require('../bus-next.js'), A = require('../bus-adapt.js');
const src = fs.readFileSync(path.join(__dirname, '..', 'bus-data.js'), 'utf8');
const data = JSON.parse(src.slice(src.indexOf('const BUS_DATA = ') + 17).trim().replace(/;$/, ''));
const routes = A.prepare(data, '20261228', 'pasco');
let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647 - 0.5;

/* Position of a trip at a minute, running `late` minutes behind, with ~50 ft noise. */
function where(pattern, trip, min) {
  const t = trip.times; let i = 1;
  while (i < t.length - 1 && t[i] < min) i++;
  const f = Math.max(0, Math.min(1, (min - t[i - 1]) / (t[i] - t[i - 1]))), a = pattern.stops[i - 1], b = pattern.stops[i];
  return { lat: a.lat + f * (b.lat - a.lat) + rnd() * 0.0003, lon: a.lon + f * (b.lon - a.lon) + rnd() * 0.0003 };
}
function drive(routeId, pattern, trip, late, minutes, tracks = new Map(), busId = 'b') {
  const start = trip.times[0] + 2 + late; let min;
  for (min = start; min <= start + minutes; min += 1 / 3) A.note(tracks, { busId, routeId, ...where(pattern, trip, min - late) }, min);
  return [A.adapt(routes, tracks, min - 1 / 3), tracks, min - 1 / 3];
}
let right = 0, wrong = 0, quiet = 0, worst = 0;
for (const [routeId, patterns] of routes) for (const pattern of patterns.values()) {
  const trip = pattern.trips[pattern.trips.length >> 1];
  for (const late of [-2, 0, 6, 14]) {
    const [out] = drive(routeId, pattern, trip, late, 8);
    if (!out.size) { quiet++; continue; }
    const [[, x]] = out;
    // A variant with the same stops and times ahead is as good as the trip itself.
    const same = x.trip.id === trip.id || pattern.stops.at(-1).id === x.pattern.stops.at(-1).id;
    if (same && Math.abs(x.delay - late) < 1.5) { right++; worst = Math.max(worst, Math.abs(x.delay - late)); } else { wrong++; console.log('wrong:', routeId, 'late', late, '-> said', x.delay.toFixed(1), 'headed', x.pattern.stops.at(-1).name, 'not', pattern.stops.at(-1).name); }
  }
}
console.log(`simulated buses: ${right} right, ${quiet} no answer, ${wrong} wrong; right ones within ${worst.toFixed(1)} min`);
assert.strictEqual(wrong, 0, 'never a confident wrong answer');
assert.ok(right > quiet * 2, 'answers most of the time');

const [routeId, patterns] = [...routes][0], pattern = [...patterns.values()][0], trip = pattern.trips[2];
assert.strictEqual(drive(routeId, pattern, trip, 5, 0.7)[0].size, 0, 'too little movement: quiet');
const [ok, tracks, min] = drive(routeId, pattern, trip, 5, 8);
assert.strictEqual(ok.size, 1);
assert.strictEqual(A.adapt(routes, tracks, min + 5).size, 0, 'silent bus stops counting');
const at = where(pattern, trip, min - 5);
A.note(tracks, { busId: 'b', routeId, ...at }, min + 4);
assert.ok(Math.abs([...A.adapt(routes, tracks, min + 4).values()][0].delay - 9) < 1, 'stuck bus gets later');
drive(routeId, pattern, trip, 5, 8, tracks, 'other');
assert.strictEqual(A.adapt(routes, tracks, min + 1).size, 0, 'two buses on one trip: trust neither');
const off = new Map(); for (let i = 0; i < 20; i++) A.note(off, { busId: 'b', routeId, lat: 28.5, lon: -82.2 + i * 0.004 }, trip.times[0] + i / 3);
assert.strictEqual(A.adapt(routes, off, trip.times[0] + 6).size, 0, 'bus off its route: quiet');
// What riders are told: discounted when near, printed time when far.
assert.strictEqual(A.expected(600, 10, 580), 600, 'half an hour off: printed time');
assert.ok(A.expected(600, 10, 602) >= 605 && A.expected(600, 10, 602) < 610, 'near: later, but leaning early');
assert.strictEqual(A.expected(600, -3, 595), 597, 'an early bus is shown early');
assert.ok(A.expected(600, 25, 605) >= 605, 'never in the past');
// Departures at a stop ahead of, and behind, a bus running 6 minutes late.
{
  const k = pattern.stops.length >> 1, stop = pattern.stops[k], t = new Map(), late = 6;
  const run = to => { for (let m = trip.times[0] + late + 1; m <= to; m += 1 / 3) A.note(t, { busId: 'z', routeId, ...where(pattern, trip, m - late) }, m); data.live = A.adapt(routes, t, to); };
  const find = to => B.nextDepartures(data, stop, { ymd: '20261228', minutes: Math.floor(to) }, 40).find(d => d.tripId === trip.id && d.wait < 200);
  const due = trip.times[k];
  run(due + 3); let d = find(due + 3);
  assert.ok(d && d.late === late && d.wait >= 1 && d.wait <= 4, 'a late bus stays listed after its printed time');
  assert.ok(!B.upcoming(data, stop, new Date('2026-12-28T06:00:00-05:00')).some(x => x.dep.late !== undefined), 'server alerts stay on printed times');
  t.clear(); run(due + late + 2); assert.strictEqual(find(due + late + 2), undefined, 'gone once it has passed');
  data.live = null;
  assert.strictEqual(find(due + 3), undefined, 'without live data, printed times only');
}
// Buses that name their trip: right from the first position, both agencies.
for (const [agency, name] of [['pasco', (t, p) => t.name], ['hernando', t => t.id.split(':')[1]]]) {
  const all = A.prepare(data, '20261228', agency);
  let good = 0, none = 0;
  for (const [routeId, patterns] of all) for (const pattern of patterns.values()) for (const late of [-2, 0, 6, 20]) {
    const trip = pattern.trips[pattern.trips.length >> 1], min = (trip.times[0] + trip.times.at(-1)) / 2 + late;
    if (min - late <= trip.times[0] + 1) continue;
    const t = new Map();
    A.note(t, { busId: 'b', routeId, trip: name(trip, pattern), ...where(pattern, trip, min - late) }, min);
    const x = [...A.adapt(all, t, min).values()][0];
    if (!x) { none++; continue; }
    assert.ok(Math.abs(x.delay - late) < 3.1, `${agency} ${routeId}: ${late} late, said ${x.delay}`);
    good++;
  }
  console.log(agency, 'one position:', good, 'right,', none, 'no answer');
  assert.ok(good > none * 3);
}
{
  const t = new Map(), first = pattern.stops[0], start = trip.times[0], bus = { busId: 'b', routeId, trip: trip.name, lat: first.lat, lon: first.lon };
  A.note(t, bus, start - 6);
  const early = [...A.adapt(routes, t, start - 6).values()][0];
  assert.ok(!early || early.delay === 0, 'waiting to leave is not running early');
  A.note(t, { ...bus, trip: '0001|Nowhere' }, start);
  assert.strictEqual(A.adapt(routes, t, start).size, 0, 'a trip we do not have: quiet');
}
// Stops keep the agency's order even when due in the same minute.
{
  const order = new Map();
  for (let i = 0; i < data.tripOrders.length; i += 2) order.set(data.stringPool[data.tripOrders[i]], data.orders[data.tripOrders[i + 1]].join());
  for (const agency of ['pasco', 'hernando']) for (const ps of A.prepare(data, '20261228', agency).values()) for (const p of ps.values()) for (const tr of p.trips) {
    assert.strictEqual(p.stops.map(s => s.id).join(), order.get(tr.id), tr.id + ' stop order');
    assert.ok(tr.times.every((m, i) => !i || m >= tr.times[i - 1]), tr.id + ' times run forward');
  }
}
// Placing buses on their road, both agencies.
for (const agency of ['pasco', 'hernando']) {
  const all = A.prepare(data, '20261228', agency);
  let roads = 0, trips = 0, checked = 0;
  for (const [routeId, patterns] of all) for (const p of patterns.values()) {
    trips++;
    const tr = p.trips[0], road = A.roadOf(data, p, tr);
    if (!road) continue;
    roads++;
    assert.strictEqual(road.stops.length, p.stops.length);
    assert.ok(road.stops.every((x, i) => !i || x >= road.stops[i - 1] - 0.011), 'stops run forward along the road');
    const t = new Map(), key = 'r|' + routeId, said = agency === 'pasco' ? tr.name : tr.id.split(':')[1];
    const v = road.line[road.line.length >> 1], due = tr.times[tr.times.length >> 1], bus = { busId: 'r', routeId, lat: v[0], lon: v[1], trip: said, mph: 30 };
    A.follow(data, all, t, bus, due);
    if (!t.has(key)) continue;
    const at = m => A.whereNow(t, key, m), a0 = at(due), a1 = at(due + 0.5), a9 = at(due + 9);
    assert.ok(Next(v, a0) < 0.01, 'starts where it reported');
    assert.ok(a1.at - a0.at <= 0.2501 && a1.at >= a0.at, 'half a minute at 30 mph is a quarter mile at most');
    assert.strictEqual(a9.at, at(due + 1).at, 'stops moving after a minute without news');
    assert.strictEqual(at(due - 1).at, a0.at, 'never moves back');
    A.follow(data, all, t, { ...bus, lat: v[0] + 1 }, due + 1);
    assert.strictEqual(A.whereNow(t, key, due + 1), null, 'off its road: no estimate');
    checked++;
  }
  console.log(agency, 'stop patterns with a road:', roads, 'of', trips, '- checked', checked);
  assert.ok(roads > trips * 0.8 && checked > roads * 0.5);
}
function Next(v, p) { return B.miles({ lat: v[0], lng: v[1] }, { lat: p.lat, lng: p.lon }); }
console.log('bus-adapt: all checks passed');
