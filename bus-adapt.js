/* Adjusts scheduled times to what buses are really doing. Each stop acts as a
   check-in point: a bus's recent positions are laid along the stop sequences
   of its route, which shows its trip, how far along it is and how late.
   Buses usually report which trip they are on, so one position is enough.
   When they don't, several are compared with every trip on the route. An
   unclear match gives no answer and the scheduled time stands. Pure functions, no DOM;
   scripts/eval-bus-adapt.js scores this against recorded buses. */
(function (root) {
  const Next = typeof module !== 'undefined' && module.exports ? require('./bus-next.js') : root.BusNext;
  const OFF_ROUTE = 0.15;    // miles from the line between two stops
  const MIN_FORWARD = 0.4;   // miles along the route before trusting a match
  const KEEP_MIN = 15;       // minutes of positions remembered per bus
  const EARLY = -8, LATE = 35; // believable minutes off schedule
  const LATE_KNOWN = 75;     // same, when the bus itself names the trip
  const CLEAR_BY = 8;        // the next-best trip must fit this much worse
  const FRESH_MIN = 3;       // a silent bus stops counting

  /* A bus names its trip by timetable id (Hernando) or by "HHMM|destination",
     its start time and headsign (Pasco). */
  const tripName = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const clock = m => String(Math.floor(m / 60) * 100 + Math.floor(m % 60)).padStart(4, '0');
  const isTrip = (trip, routeId, said) => trip.id === routeId.split(':')[0] + ':' + said || trip.name === tripName(said);

  /* Today's trips by route, grouped by stop sequence. */
  function prepare(data, ymd, agencyId) {
    const trips = new Map();
    for (const stop of Object.values(data.stops)) {
      if (stop.agencyId !== agencyId || stop.lat == null) continue;
      for (const route of stop.routes) for (const a of route.arrivals) {
        if (!Next.serviceRuns(data.services[data.stringPool[a[1]]], ymd)) continue;
        const id = data.stringPool[a[0]];
        if (!trips.has(id)) trips.set(id, { id, routeId: route.routeId, headsign: data.stringPool[a[2]], calls: [] });
        trips.get(id).calls.push([a[3], stop]);
      }
    }
    const routes = new Map();
    for (const trip of trips.values()) {
      trip.calls = Next.inOrder(data, trip.id, trip.calls, c => c[1].id, c => c[0]);
      if (trip.calls.length < 3) continue;
      const key = trip.calls.map(c => c[1].id).join();
      if (!routes.has(trip.routeId)) routes.set(trip.routeId, new Map());
      const patterns = routes.get(trip.routeId);
      if (!patterns.has(key)) {
        // Flat x/y in miles is plenty accurate across one county.
        const cos = Math.cos(trip.calls[0][1].lat * Math.PI / 180) * 69.17;
        const xy = p => [p.lon * cos, p.lat * 69.05];
        const pts = trip.calls.map(c => xy(c[1])), along = [0];
        for (let i = 1; i < pts.length; i++) along.push(along[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
        patterns.set(key, { xy, pts, along, stops: trip.calls.map(c => c[1]), trips: [] });
      }
      patterns.get(key).trips.push({ id: trip.id, name: tripName(clock(trip.calls[0][0]) + '|' + trip.headsign), times: trip.calls.map(c => c[0]) });
    }
    return routes;
  }

  /* Best way to lay the positions along a stop sequence without going
     backwards. Null if they don't fit. */
  function fit(pattern, track) {
    const { pts, along } = pattern, n = pts.length - 1;
    let prev = null; // per segment: { cost, first, at }
    for (const p of track) {
      const [x, y] = pattern.xy(p), cur = new Array(n).fill(null);
      let best = null; // cheapest earlier state on any segment before this one
      for (let i = 0; i < n; i++) {
        const [ax, ay] = pts[i], dx = pts[i + 1][0] - ax, dy = pts[i + 1][1] - ay, len2 = dx * dx + dy * dy;
        const f = len2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
        const off = Math.hypot(x - ax - f * dx, y - ay - f * dy), at = along[i] + f * (along[i + 1] - along[i]);
        const same = prev && prev[i];
        let from = best;
        // Within one segment, allow a little backwards GPS wobble.
        if (same && at >= same.at - 0.03 && (!from || same.cost < from.cost)) from = same;
        if (off <= OFF_ROUTE && (!prev || from)) {
          cur[i] = { cost: (from ? from.cost : 0) + off * off, first: from ? from.first : at, at: from ? Math.max(at, from.at) : at };
        }
        if (same && (!best || same.cost < best.cost)) best = same;
      }
      if (!cur.some(Boolean)) return null;
      prev = cur;
    }
    let end = null;
    for (const s of prev) if (s && (!end || s.cost < end.cost)) end = s;
    return { at: end.at, forward: end.at - end.first, error: Math.sqrt(end.cost / track.length) };
  }

  /* Every distance along the route where a bus at this point could be. */
  function places(pattern, p) {
    const { pts, along } = pattern, [x, y] = pattern.xy(p), out = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, ay] = pts[i], dx = pts[i + 1][0] - ax, dy = pts[i + 1][1] - ay, len2 = dx * dx + dy * dy;
      const f = len2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
      if (Math.hypot(x - ax - f * dx, y - ay - f * dy) <= OFF_ROUTE) out.push(along[i] + f * (along[i + 1] - along[i]));
    }
    return out;
  }

  /* Scheduled minute at a distance along the route. */
  function timeAt(pattern, times, at) {
    let i = 1;
    while (i < times.length - 1 && pattern.along[i] < at) i++;
    const gap = pattern.along[i] - pattern.along[i - 1];
    return times[i - 1] + (gap ? Math.max(0, Math.min(1, (at - pattern.along[i - 1]) / gap)) : 0) * (times[i] - times[i - 1]);
  }

  /* Remember a position. `min` is minutes since midnight at the agency when
     the bus was there; `bus.trip` is the trip it reports, if any. */
  function note(tracks, bus, min) {
    const key = bus.busId + '|' + bus.routeId;
    let t = tracks.get(key);
    if (!t) tracks.set(key, t = { busId: bus.busId, routeId: bus.routeId, points: [], seen: min });
    // Past midnight, or on to its next trip.
    if (min < t.seen - 60 || (bus.trip || null) !== t.trip) t.points = [];
    else if (min < t.seen) return; // older than what we have
    t.trip = bus.trip || null;
    t.seen = min;
    const last = t.points[t.points.length - 1];
    const moved = !last || Next.miles({ lat: last.lat, lng: last.lon }, { lat: bus.lat, lng: bus.lon }) > 0.02;
    if (moved) t.points.push({ lat: bus.lat, lon: bus.lon, min });
    while (t.points.length > 1 && t.points[0].min < min - KEEP_MIN) t.points.shift();
  }

  /* For a bus that says which trip it is on. A route can pass one spot twice:
     then there is no answer until its movement shows which pass this is. */
  function matchKnown(patterns, track) {
    const min = track.seen;
    for (const pattern of patterns.values()) for (const trip of pattern.trips) {
      if (!isTrip(trip, track.routeId, track.trip)) continue;
      const option = at => {
        let delay = min - timeAt(pattern, trip.times, at);
        // Waiting at the first stop before it is due to leave: on time.
        if (at < 0.1 && min < trip.times[0]) delay = 0;
        return { pattern, trip, delay, at };
      };
      const believable = o => o.delay >= EARLY && o.delay <= LATE_KNOWN;
      for (const count of [24, 12, 7]) {
        const f = track.points.length >= 3 && fit(pattern, track.points.slice(-count));
        if (f && f.forward >= MIN_FORWARD) { const o = option(f.at); return believable(o) ? o : null; }
      }
      const spots = places(pattern, track.points[track.points.length - 1]).map(option).filter(believable).sort((a, b) => Math.abs(a.delay) - Math.abs(b.delay));
      if (!spots.length) return null;
      const rival = spots.find(o => Math.abs(o.delay - spots[0].delay) > 3);
      return rival ? null : spots[0];
    }
    return null;
  }

  /* Which trip this bus is running and how late it is, or null if unclear. */
  function match(routes, track, min) {
    const patterns = routes.get(track.routeId);
    if (!patterns || min - track.seen > FRESH_MIN) return null;
    if (track.trip) {
      return matchKnown(patterns, track); // null if our timetable lacks that trip
    }
    // A long history can include the turn at the end of the line: if it
    // doesn't fit, try only the newest part.
    for (const count of [24, 12, 7]) {
      const pts = track.points.slice(-count);
      if (pts.length < 3) return null;
      let gone = 0;
      for (let i = 1; i < pts.length; i++) gone += Next.miles({ lat: pts[i - 1].lat, lng: pts[i - 1].lon }, { lat: pts[i].lat, lng: pts[i].lon });
      const options = [];
      for (const pattern of patterns.values()) {
        const f = fit(pattern, pts);
        if (!f || f.forward < MIN_FORWARD || f.forward < gone * 0.6) continue;
        for (const trip of pattern.trips) {
          const delay = min - timeAt(pattern, trip.times, f.at);
          if (delay >= EARLY && delay <= LATE) options.push({ pattern, trip, delay, at: f.at, score: Math.abs(delay) + f.error * 60 });
        }
      }
      if (options.length) {
        options.sort((a, b) => a.score - b.score);
        // Trips that agree on the lateness (route variants) don't conflict.
        const rival = options.find(o => Math.abs(o.delay - options[0].delay) > 3);
        if (rival && rival.score - options[0].score < CLEAR_BY) return null;
        return options[0];
      }
      if (track.points.length <= count) continue;
    }
    return null;
  }

  /* Minute to tell riders to expect a bus. Late buses catch up, so the delay
     is discounted by how far off the bus is, and beyond TRUST_MIN the printed
     time does better (measured with eval-bus-adapt.js, 2026-12-24) unless it
     has already passed. */
  const TRUST_MIN = 10, DISCOUNT = 0.3;
  function expected(sched, delay, min) {
    const ahead = sched + delay - min;
    if (ahead > TRUST_MIN && sched >= min) return sched;
    return delay <= 0 ? sched + delay : Math.max(sched, min, sched + delay - DISCOUNT * Math.max(0, ahead));
  }

  /* All clear matches right now: tripId -> { delay, busId, last }. If two
     buses claim one trip, neither is trusted. */
  function adapt(routes, tracks, min) {
    const out = new Map(), clash = new Set();
    for (const track of tracks.values()) {
      const m = match(routes, track, min);
      if (!m) continue;
      if (out.has(m.trip.id)) clash.add(m.trip.id);
      let i = m.pattern.along.length - 1;
      while (i > 0 && m.pattern.along[i] > m.at + 0.02) i--;
      out.set(m.trip.id, { delay: m.delay, busId: track.busId, routeId: track.routeId, last: m.pattern.stops[i], index: i, pattern: m.pattern, trip: m.trip,
        along: stopId => m.pattern.stops.findIndex(s => s.id === stopId) <= i, // already passed that stop
        expected: sched => expected(sched, m.delay, min) });
    }
    for (const id of clash) out.delete(id);
    return out;
  }

  /* ---- Where a bus is now, along the real road ----
     A position is already some seconds old when it arrives. The bus is placed
     on its trip's road (GTFS shape) and moved on at its speed until the next
     report. Scored by scripts/eval-bus-position.js. */
  const ON_ROAD = 0.1;       // miles from the road before we don't trust it
  const STOP_TO_ROAD = 0.4;  // stops can sit well off the drawn line
  const MOVE_MAX = 1;        // minutes to keep moving a bus without news
  const TOP_MPH = 65;

  /* A road in miles, with how far along it each of the trip's stops is. */
  const roadCache = new WeakMap();
  function roadOf(data, pattern, trip) {
    if (!data.roads || !data.tripRoads) return null;
    if (!roadCache.has(data)) {
      const of = new Map();
      for (let i = 0; i < data.tripRoads.length; i += 2) of.set(data.stringPool[data.tripRoads[i]], data.tripRoads[i + 1]);
      roadCache.set(data, { of, built: new Map() });
    }
    const { of, built } = roadCache.get(data), n = of.get(trip.id);
    if (n === undefined) return null;
    if (!built.has(pattern)) built.set(pattern, new Map());
    const mine = built.get(pattern);
    if (mine.has(n)) return mine.get(n);
    // Long straight pieces are cut up, so stops have enough places to attach.
    const line = data.roads[n].flatMap((b, i, all) => {
      if (!i) return [b];
      const a = all[i - 1], cuts = Math.ceil(Math.hypot((b[0] - a[0]) * 69.05, (b[1] - a[1]) * 61) / 0.05) || 1;
      return Array.from({ length: cuts }, (_, k) => [a[0] + (b[0] - a[0]) * (k + 1) / cuts, a[1] + (b[1] - a[1]) * (k + 1) / cuts]);
    });
    const pts = line.map(([lat, lon]) => pattern.xy({ lat, lon })), along = [0];
    for (let i = 1; i < pts.length; i++) along.push(along[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    let road = { xy: pattern.xy, line, pts, along, stops: [] };
    // Stops in order along the road, at the least total distance from it.
    let prev = [{ at: 0, cost: 0, from: null }];
    for (const stop of pattern.stops) {
      const cur = [];
      for (const s of spotsOn(road, stop, STOP_TO_ROAD)) {
        let from = null;
        for (const p of prev) if (p.at <= s.at + 0.01 && (!from || p.cost < from.cost)) from = p;
        if (from) cur.push({ at: s.at, cost: from.cost + s.off * s.off, from });
      }
      if (!cur.length) { road = null; break; }
      prev = cur;
    }
    if (road) for (let e = prev.reduce((a, b) => (b.cost < a.cost ? b : a)); e.from; e = e.from) road.stops.unshift(e.at);
    mine.set(n, road);
    return road;
  }
  function spotsOn(road, p, max) {
    const [x, y] = road.xy(p), { pts, along } = road, out = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, ay] = pts[i], dx = pts[i + 1][0] - ax, dy = pts[i + 1][1] - ay, len2 = dx * dx + dy * dy;
      const f = len2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
      const off = Math.hypot(x - ax - f * dx, y - ay - f * dy);
      if (off <= max) out.push({ at: along[i] + f * (along[i + 1] - along[i]), off });
    }
    return out;
  }

  /* Remember a report on its road. `min` is when the bus was there. */
  function follow(data, routes, roadTracks, bus, min) {
    const key = bus.busId + '|' + bus.routeId;
    let t = roadTracks.get(key);
    if (t && t.trip === bus.trip && min <= t.min && min > t.min - 60) return; // nothing new
    if (!bus.trip) { roadTracks.delete(key); return; }
    if (!t || t.trip !== bus.trip || min <= t.min) {
      let found = null;
      for (const pattern of (routes.get(bus.routeId) || new Map()).values()) for (const trip of pattern.trips) if (!found && isTrip(trip, bus.routeId, bus.trip)) found = { pattern, trip };
      const road = found && roadOf(data, found.pattern, found.trip);
      if (!road) { roadTracks.delete(key); return; }
      t = { trip: bus.trip, times: found.trip.times, road, past: [], min: -1e9 };
      roadTracks.set(key, t);
    }
    const last = t.past[t.past.length - 1];
    let best = null;
    for (const s of spotsOn(t.road, bus, ON_ROAD)) {
      let cost;
      if (last) {
        const gone = s.at - last.at;
        if (gone < -0.05 || gone > (min - last.min) * TOP_MPH / 60 + 0.15) continue;
        cost = s.off + 0.05 * Math.abs(gone);
      } else {
        // The road may pass here twice: take the pass the timetable suits.
        const late = min - timeAt({ along: t.road.stops }, t.times, s.at);
        if (late < EARLY - 4 || late > LATE_KNOWN) continue;
        cost = s.off + 0.01 * Math.abs(late);
      }
      if (!best || cost < best.cost) best = { at: s.at, cost };
    }
    if (!best) { roadTracks.delete(key); return; } // off its road: show the plain report
    t.min = min;
    t.past.push({ at: last ? Math.max(best.at, last.at) : best.at, min });
    while (t.past.length > 2 && t.past[1].min <= min - 2) t.past.shift();
    const first = t.past[0], now = t.past[t.past.length - 1];
    // Its own speedometer if it sends one, else its pace over about 2 minutes.
    t.mph = Number.isFinite(bus.mph) ? bus.mph : now.min - first.min > 0.2 ? (now.at - first.at) / (now.min - first.min) * 60 : 0;
    t.mph = Math.max(0, Math.min(TOP_MPH, t.mph));
  }

  /* Best estimate of where a followed bus is at `min`, or null. */
  function whereNow(roadTracks, key, min) {
    const t = roadTracks.get(key);
    if (!t) return null;
    const { road } = t, now = t.past[t.past.length - 1];
    const end = Math.max(now.at, road.stops[road.stops.length - 1]);
    const at = Math.min(end, now.at + t.mph / 60 * Math.max(0, Math.min(MOVE_MAX, min - t.min)));
    let i = 1;
    while (i < road.along.length - 1 && road.along[i] < at) i++;
    const gap = road.along[i] - road.along[i - 1], f = gap ? Math.max(0, Math.min(1, (at - road.along[i - 1]) / gap)) : 0;
    const a = road.line[i - 1], b = road.line[i], p = road.pts[i - 1], q = road.pts[i];
    return { lat: a[0] + f * (b[0] - a[0]), lon: a[1] + f * (b[1] - a[1]), at,
      course: gap ? (Math.atan2(q[0] - p[0], q[1] - p[1]) * 180 / Math.PI + 360) % 360 : null };
  }

  const api = { isTrip, prepare, fit, note, match, adapt, expected, roadOf, follow, whereNow };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BusAdapt = api;
})(this);
