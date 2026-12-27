#!/usr/bin/env node
/* node scripts/eval-bus-adapt.js <recording.jsonl> [skip] — replays recorded buses
   and compares adjusted times and the printed schedule with when each bus
   really reached each stop. Only information available at that moment is used
   to predict. */
const fs = require('fs'), path = require('path');
const B = require('../bus-next.js'), A = require('../bus-adapt.js');
const file = process.argv[2], skip = Number(process.argv[3] || 0); // score only after this many polls
const src = fs.readFileSync(path.join(__dirname, '..', 'bus-data.js'), 'utf8');
const data = JSON.parse(src.slice(src.indexOf('const BUS_DATA = ') + 17).trim().replace(/;$/, ''));
B.applyHolidays(data);
const [, agency, y, m, d] = path.basename(file).match(/^(\w+)-(\d{4})-(\d\d)-(\d\d)/);
const ymd = y + m + d, routes = A.prepare(data, ymd, agency);
const polls = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
const clock = t => { const n = B.nowInZone(new Date(t * 1000), data.agencyTimezone); return n.minutes + (t % 60) / 60; };
const seen = new Map(); // bus -> [[min, lat, lon]]
for (const p of polls) { p.min = clock(p.t); for (const [id, r, lat, lon] of p.b) { const k = id + '|' + r; if (!seen.has(k)) seen.set(k, []); seen.get(k).push([p.min, lat, lon]); } }

/* When the bus next came within 0.08 mi of the stop: its closest moment. */
function reached(key, stop, after) {
  let best = null;
  for (const [min, lat, lon] of seen.get(key)) {
    if (min < after) continue;
    const mi = B.miles({ lat, lng: lon }, { lat: stop.lat, lng: stop.lon });
    if (mi <= 0.08) { if (!best || mi < best[1]) best = [min, mi]; }
    else if (best) return best[0];
  }
  return null; // never got there, or still there when the recording ended
}
const tracks = new Map(), rows = [];
let busPolls = 0, matched = 0, nextScore = 0;
for (const p of polls) {
  for (const [busId, r, lat, lon] of p.b) A.note(tracks, { busId, routeId: agency + ':' + r, lat, lon }, p.min);
  if (polls.indexOf(p) < skip || p.min < nextScore) continue;
  nextScore = p.min + 2;
  const now = A.adapt(routes, tracks, p.min);
  busPolls += p.b.length; matched += now.size;
  for (const x of now.values()) {
    const key = x.busId + '|' + x.routeId.split(':')[1];
    for (let i = x.index + 1; i < x.trip.times.length; i++) {
      const sched = x.trip.times[i], ahead = sched + x.delay - p.min;
      if (ahead < 1 || ahead > 40) continue;
      const real = reached(key, x.pattern.stops[i], p.min);
      if (real != null) rows.push({ ahead, sched: real - sched, adj: real - A.expected(sched, x.delay, p.min), delay: x.delay, route: key.split('|')[1] });
    }
  }
}
if (process.env.ROWS) fs.writeFileSync(process.env.ROWS, JSON.stringify(rows));
const q = (a, f) => a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * f))] : NaN;
const line = (name, rs) => { if (!rs.length) return; const s = rs.map(r => Math.abs(r.sched)), a = rs.map(r => Math.abs(r.adj));
  console.log(name.padEnd(14), String(rs.length).padStart(6), ' schedule off by', q(s, .5).toFixed(1), '/', q(s, .9).toFixed(1), '  adjusted', q(a, .5).toFixed(1), '/', q(a, .9).toFixed(1),
    '  bus >2 min before told: schedule', (100 * rs.filter(r => r.sched < -2).length / rs.length).toFixed(0) + '%', 'adjusted', (100 * rs.filter(r => r.adj < -2).length / rs.length).toFixed(0) + '%'); };
console.log(`${polls.length} polls, ${((polls.at(-1).t - polls[0].t) / 60).toFixed(0)} min; buses matched to a trip ${(100 * matched / busPolls).toFixed(0)}% of the time`);
console.log('minutes, typical / worst tenth');
line('all', rows);
for (const [a, b] of [[1, 5], [5, 10], [10, 20], [20, 40]]) line(`${a}-${b} min away`, rows.filter(r => r.ahead >= a && r.ahead < b));
for (const r of [...new Set(rows.map(r => r.route))].sort()) line('route ' + r, rows.filter(x => x.route === r));
