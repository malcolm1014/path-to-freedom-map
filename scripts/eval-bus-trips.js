#!/usr/bin/env node
/* node scripts/eval-bus-trips.js <agency-YYYY-MM-DD-trips.jsonl>
   Replays a recording made by record-buses.js and compares, with when each bus
   really reached each stop: the printed time, the adjusted time when the trip
   is guessed, the adjusted time when the bus names its trip, and (Pasco) the
   agency's own prediction. Predictions only use what was known at that moment.
   A bus only counts as reaching a stop while it was still on that trip. */
const fs = require('fs'), path = require('path');
const B = require('../bus-next.js'), A = require('../bus-adapt.js');
const file = process.argv[2];
const src = fs.readFileSync(path.join(__dirname, '..', 'bus-data.js'), 'utf8');
const data = JSON.parse(src.slice(src.indexOf('const BUS_DATA = ') + 17).trim().replace(/;$/, ''));
B.applyHolidays(data);
const [, agency, y, m, d] = path.basename(file).match(/^(\w+)-(\d{4})-(\d\d)-(\d\d)/);
const routes = A.prepare(data, y + m + d, agency);
const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
const base = (() => { const n = B.nowInZone(new Date(lines[0].t * 1000), data.agencyTimezone); return lines[0].t - n.minutes * 60 - lines[0].t % 60; })();
const minute = t => (t - base) / 60;
const polls = lines.filter(l => l.b), asked = lines.filter(l => l.p);
const seen = new Map();
for (const p of polls) for (const [id, r, lat, lon, , , trip, fix] of p.b) {
  const k = id + '|' + r + '|' + trip; if (!seen.has(k)) seen.set(k, []); seen.get(k).push([minute(fix || p.t), lat, lon]);
}
function reached(key, stop, after) {
  let best = null;
  for (const [min, lat, lon] of seen.get(key) || []) {
    if (min < after) continue;
    const mi = B.miles({ lat, lng: lon }, { lat: stop.lat, lng: stop.lon });
    if (mi <= 0.08) { if (!best || mi < best[1]) best = [min, mi]; } else if (best) return best[0];
  }
  return null;
}
/* agency predictions: trip|stop -> [[minute asked, predicted minute]] */
const theirs = new Map();
for (const l of asked) for (const [stop, trip, , edt] of l.p) if (edt) { const k = agency + ':' + trip + '|' + agency + ':' + stop; if (!theirs.has(k)) theirs.set(k, []); theirs.get(k).push([minute(l.t), minute(edt)]); }
const guess = new Map(), named = new Map(), rows = [];
const count = { buses: 0, guess: 0, named: 0, first: 0, firstOk: 0 }, met = new Set();
let next = 0;
for (const p of polls) {
  const now = minute(p.t);
  for (const [busId, r, lat, lon, , , trip, fix] of p.b) {
    if (!r) continue;
    const bus = { busId, routeId: agency + ':' + r, lat, lon };
    A.note(guess, bus, now); A.note(named, { ...bus, trip }, minute(fix || p.t));
  }
  if (now < next) continue;
  next = now + 1;
  const g = A.adapt(routes, guess, now), n = A.adapt(routes, named, now);
  count.buses += p.b.length; count.guess += g.size; count.named += n.size;
  for (const x of n.values()) {
    const bus = p.b.find(b => b[0] === x.busId); if (!bus) continue;
    const key = [bus[0], bus[1], bus[6]].join('|');
    for (let i = x.index + 1; i < x.trip.times.length; i++) {
      const sched = x.trip.times[i], stop = x.pattern.stops[i], ahead = sched + x.delay - now;
      if (ahead < 1 || ahead > 60) continue;
      const real = reached(key, stop, now); if (real == null) continue;
      const old = g.get(x.trip.id), t = (theirs.get(x.trip.id + '|' + stop.id) || []).filter(a => a[0] <= now && a[0] > now - 2).pop();
      rows.push({ ahead: real - now, sched: real - sched, raw: real - (sched + x.delay), delay: x.delay, now, real, s: sched, stopIndex: i,
        old: real - (old ? old.expected(sched) : sched), adj: real - x.expected(sched), theirs: t ? real - t[1] : null, route: bus[1], est: false });
    }
  }
}
if (process.env.ROWS) fs.writeFileSync(process.env.ROWS, JSON.stringify(rows));
const q = (a, f) => a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * f))].toFixed(1) : '-';
const cell = (rs, k) => { const v = rs.filter(r => r[k] != null).map(r => r[k]), a = v.map(Math.abs); return `${q(a, .5)}/${q(a, .9)} ${v.length ? Math.round(100 * v.filter(x => x < -2).length / v.length) : '-'}%`.padStart(14); };
const line = (name, rs, ks = ['sched', 'old', 'raw', 'adj']) => rs.length && console.log(name.padEnd(16), String(rs.length).padStart(6), ...ks.map(k => cell(rs, k)));
console.log(`${polls.length} polls over ${((polls.at(-1).t - polls[0].t) / 60).toFixed(0)} min; share of buses placed on a trip: guessed ${Math.round(100 * count.guess / count.buses)}%, named ${Math.round(100 * count.named / count.buses)}%`);
console.log('Minutes wrong: typical/worst tenth, then how often the bus came >2 min before told');
console.log(' '.repeat(23), ...['printed', 'old guess', 'schedule+delay', 'new'].map(s => s.padStart(14)));
line('all', rows);
for (const [a, b] of [[0, 5], [5, 10], [10, 20], [20, 30], [30, 60]]) line(`${a}-${b} min away`, rows.filter(r => r.ahead >= a && r.ahead < b));
for (const r of [...new Set(rows.map(r => r.route))].sort()) line('route ' + r, rows.filter(x => x.route === r));
const both = rows.filter(r => r.theirs != null);
if (both.length) { console.log('\nwhere the agency also predicted:', ' '.repeat(1), ...['printed', 'agency', 'new'].map(s => s.padStart(14))); line('all', both, ['sched', 'theirs', 'adj']); for (const [a, b] of [[0, 10], [10, 20], [20, 60]]) line(`${a}-${b} min away`, both.filter(r => r.ahead >= a && r.ahead < b), ['sched', 'theirs', 'adj']); }
