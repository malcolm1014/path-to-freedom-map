#!/usr/bin/env node
/* node scripts/eval-bus-position.js <agency-YYYY-MM-DD-trips.jsonl>
   Replays a recording made by record-buses.js: after each report, how far off
   is the estimated position when the next reports come in, against leaving the
   bus where it last reported? */
const fs = require('fs'), path = require('path');
const B = require('../bus-next.js'), A = require('../bus-adapt.js');
const file = process.argv[2];
const src = fs.readFileSync(path.join(__dirname, '..', 'bus-data.js'), 'utf8');
const data = JSON.parse(src.slice(src.indexOf('const BUS_DATA = ') + 17).trim().replace(/;$/, ''));
B.applyHolidays(data);
const [, agency, y, m, d] = path.basename(file).match(/^(\w+)-(\d{4})-(\d\d)-(\d\d)/);
const routes = A.prepare(data, y + m + d, agency);
const polls = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.b);
const n0 = B.nowInZone(new Date(polls[0].t * 1000), data.agencyTimezone), base = polls[0].t - n0.minutes * 60 - polls[0].t % 60;
const reports = new Map();
let all = 0;
for (const p of polls) for (const [id, r, lat, lon, , mph, trip, fix] of p.b) {
  if (!r || !trip) continue;
  const k = id + '|' + agency + ':' + r, min = ((fix && p.t - fix < 82800 ? fix : p.t) - base) / 60; // an "age" of a day is only their clock running ahead
  if (!reports.has(k)) reports.set(k, []);
  const list = reports.get(k), last = list.at(-1);
  if (last && (min <= last.min || (last.lat === lat && last.lon === lon && last.min > min - 0.2))) continue;
  list.push({ busId: id, routeId: agency + ':' + r, lat, lon, trip, mph: agency === 'pasco' ? mph : null, min }); all++;
}
const rows = [];
let placed = 0;
for (const [k, list] of reports) {
  const tracks = new Map();
  list.forEach((bus, i) => {
    A.follow(data, routes, tracks, bus, bus.min);
    if (!tracks.has(k)) return;
    placed++;
    for (const next of list.slice(i + 1, i + 7)) {
      const age = (next.min - bus.min) * 60;
      if (age > 90 || next.trip !== bus.trip) break;
      const at = A.whereNow(tracks, k, next.min), here = { lat: next.lat, lng: next.lon };
      rows.push([age, B.miles(here, { lat: bus.lat, lng: bus.lon }) * 5280, B.miles(here, { lat: at.lat, lng: at.lon }) * 5280]);
    }
  });
}
const q = (a, f) => a.sort((x, z) => x - z)[Math.min(a.length - 1, Math.floor(a.length * f))].toFixed(0);
console.log(`${agency}: ${all} reports, ${Math.round(100 * placed / all)}% placed on their road. Feet off, typical/worst tenth:`);
for (const [a, b] of [[0, 30], [30, 60], [60, 90]]) {
  const rs = rows.filter(r => r[0] >= a && r[0] < b + (b === 90));
  if (rs.length) console.log(`  report ${a}-${b} s old (${rs.length}): last report ${q(rs.map(r => r[1]), .5)}/${q(rs.map(r => r[1]), .9)}, estimate ${q(rs.map(r => r[2]), .5)}/${q(rs.map(r => r[2]), .9)}`);
}
