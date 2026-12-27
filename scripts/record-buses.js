#!/usr/bin/env node
/* node scripts/record-buses.js <folder> [hours=12]
   Saves what the two agencies' own trackers say, for scoring arrival times
   against what buses really did (eval-bus-adapt.js). One file per agency and
   day. Every 20 seconds, one line of buses:
     {"t":epochSeconds,"b":[[busId,routeId,lat,lon,course,speed,trip,fixEpoch],...]}
   `trip` is Hernando's GTFS trip id, or Pasco's "HHMM start|destination".
   Once a minute, Pasco's own predictions at a few stops:
     {"t":epochSeconds,"p":[[stopId,tripId,scheduledEpoch,predictedEpoch],...]}
   Driver names in the Pasco feed are never saved. */
const fs = require('fs'), path = require('path');
const [dir, hours = '12'] = process.argv.slice(2);
if (!dir) { console.error('usage: record-buses.js <folder> [hours]'); process.exit(1); }
const src = fs.readFileSync(path.join(__dirname, '..', 'bus-data.js'), 'utf8');
const data = JSON.parse(src.slice(src.indexOf('const BUS_DATA = ') + 17).trim().replace(/;$/, ''));
const PASCO = 'https://gopasco.rideralerts.com/InfoPoint/rest/';
const PASSIO = 'https://passiogo.com/mapGetData.php';
const routeIds = Object.values(data.routes).filter(r => r.agencyId === 'pasco').map(r => r.id.split(':')[1]);
// One stop 60% of the way along each route: far enough for delays to show.
const stops = [...new Set(routeIds.map(id => { const s = data.routes['pasco:' + id].stopIds; return s.length && s[Math.floor(s.length * 0.6)].split(':')[1]; }).filter(Boolean))];
const end = Date.now() + Number(hours) * 3600e3, count = { hernando: 0, pasco: 0, stops: 0, missed: 0 };
const sec = s => { const m = /\((\d+)/.exec(s || ''); return m ? Math.round(m[1] / 1000) : null; };
async function get(url, body) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000), ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}
function save(agency, row) {
  const t = Math.round(Date.now() / 1000), day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(t * 1000));
  fs.appendFileSync(path.join(dir, `${agency}-${day}-trips.jsonl`), JSON.stringify({ t, ...row }) + '\n');
}
/* Whole minutes since Hernando's tracker heard from a bus: it only gives "05:08 PM". */
function quietMinutes(created, now = new Date()) {
  const m = /^(\d+):(\d\d) (AM|PM)$/.exec(created || '');
  if (!m) return null;
  const [h, min] = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(now).split(':').map(Number);
  const quiet = (h * 60 + min - (Number(m[1]) % 12 + (m[3] === 'PM' ? 12 : 0)) * 60 - Number(m[2]) + 1440) % 1440;
  return quiet > 1430 ? 0 : quiet; // their clock slightly ahead of ours
}
const attempt = (name, f) => f().then(() => count[name]++, e => { count.missed++; console.log(new Date().toISOString(), name, 'missed:', e.message); });
let groups = null;
const hernando = async () => {
  groups = groups || new Map((await get(PASSIO + '?getRoutes=2', { systemSelected0: '5732', amount: 1 })).all.map(r => [String(r.myid), String(r.groupId)]));
  const { buses } = await get(PASSIO + '?getBuses=2', { s0: '5732', sA: 1 });
  save('hernando', { b: Object.values(buses).flat().filter(v => v.latitude != null).map(v => [String(v.deviceId), groups.get(String(v.routeId)) || null, +v.latitude, +v.longitude, Math.round(v.calculatedCourse), null, v.tripId, quietMinutes(v.createdTime) >= 2 ? Math.round(Date.now() / 1000) - 60 * quietMinutes(v.createdTime) : null]) });
};
const pasco = async () => {
  const list = await get(PASCO + 'Vehicles/GetAllVehiclesForRoutes?routeIDs=' + routeIds);
  save('pasco', { b: list.map(v => [String(v.VehicleId), String(v.RouteId), v.Latitude, v.Longitude, v.Heading, v.Speed, String(v.TripId).padStart(4, '0') + '|' + v.Destination, sec(v.LastUpdated)]) });
};
const predictions = async () => {
  const p = [];
  for (const id of stops) for (const s of await get(PASCO + 'StopDepartures/Get/' + id)) for (const r of s.RouteDirections) for (const d of r.Departures) p.push([id, d.Trip.GtfsTripId, sec(d.SDT), sec(d.EDT)]);
  save('pasco', { p });
};
(async () => {
  for (let i = 0; Date.now() < end; i++) {
    const started = Date.now();
    await Promise.all([attempt('hernando', hernando), attempt('pasco', pasco), ...(i % 3 ? [] : [attempt('stops', predictions)])]);
    await new Promise(r => setTimeout(r, Math.max(1000, 20000 - (Date.now() - started))));
  }
  console.log('done:', JSON.stringify(count));
})();
