/* "Next bus near me" logic — pure functions over BUS_DATA (bus-data.js), no
   DOM, so scripts/test-bus-next.js can run it under Node. All times are
   SCHEDULED times from the agencies' GTFS feeds, not live predictions, except
   liveNear(), which measures distance to buses reporting their position. */
(function (root) {
  const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const DETOUR = 1.3;     // street distance vs straight line
  const WALK_MPH = 3;
  const BUFFER_MIN = 3;   // be at the stop this early
  const EST_BUFFER_MIN = 8; // earlier still when the time is our estimate
  const MAX_MILES = 10;   // farther than this = not a covered area
  const ALERT_WALK_MIN = 15; // only alert about stops this close
  const ARRIVING_MIN = 3;    // "bus is coming" buzz this long before it
  const AREA_MILES = 1;      // live bus is "in your area"
  const HERE_MILES = 0.25;   // live bus is "almost here"
  const RESET_MILES = 1.5;   // gone this far, its next visit buzzes again
  const MOVED_MILES = 0.03;  // smaller moves are GPS noise
  const PARKED_MS = 180000;  // no movement this long = stopped
  const LIVE_MPH = 20;       // on the fast side, so the guess errs early

  function miles(a, b) {
    const R = 3958.8, toR = d => d * Math.PI / 180;
    const s = Math.sin(toR(b.lat - a.lat) / 2) ** 2 +
      Math.cos(toR(a.lat)) * Math.cos(toR(b.lat)) * Math.sin(toR(b.lng - a.lng) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  const walkMinutes = mi => Math.ceil(mi * DETOUR / WALK_MPH * 60);

  /* Wall clock in the AGENCY's timezone, whatever the phone is set to. */
  function nowInZone(date, timeZone) {
    const p = {};
    for (const x of new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric',
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(date)) p[x.type] = x.value;
    return { ymd: p.year + p.month + p.day, minutes: Number(p.hour) % 24 * 60 + Number(p.minute) };
  }

  const toUTC = ymd => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  const dayName = ymd => DAYS[toUTC(ymd).getUTCDay()];
  function addDays(ymd, n) {
    const d = toUTC(ymd);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10).replace(/-/g, '');
  }

  /* Holidays the agencies announce on their websites but leave out of their
     GTFS feeds. UPDATE EVERY DECEMBER from:
       hernandocounty.us/living-here/transit-thebus/holiday-schedule/
       pascocountyfl.gov/services/gopasco/about/bus_schedules_and_maps.php
     Checked 2026-12-27: only 2026 was posted. The 2027 dates below are NOT
     CONFIRMED: they are each agency's 2026 holidays moved to the 2027 calendar.
     July 4, 2027 is a Sunday. Monday July 5 is left as a normal day because
     GoPasco ran on the observed day in 2026; TheBus has not said. */
  const HOLIDAYS = {
    // Its feed marks some service as daily, but TheBus runs Monday to Saturday
    // only (county notice of 2026-08-14).
    hernando: { closed: ['20261224', '20261225', '20270101', '20270118', '20270531', '20270704', '20270906', '20271125', '20271224', '20271225', '20280101'], saturday: [], noSundays: true },
    pasco: { closed: ['20261225', '20270101', '20270531', '20270704', '20270906', '20271125', '20271225', '20280101'], saturday: ['20261224', '20261231', '20271224', '20271231'] },
  };

  /* Marks those dates on the services. Call once, right after loading. */
  function applyHolidays(data, holidays = HOLIDAYS) {
    for (const [agency, h] of Object.entries(holidays)) {
      const mine = Object.entries(data.services).filter(([id]) => id.startsWith(agency + ':')).map(([, svc]) => svc);
      const swaps = h.saturday.map(ymd => {
        const saturday = addDays(ymd, 6 - toUTC(ymd).getUTCDay());
        return [ymd, new Set(mine.filter(svc => serviceRuns(svc, saturday)))];
      });
      for (const svc of mine) {
        svc.removedDates.push(...h.closed);
        if (h.noSundays) { svc.sunday = false; svc.addedDates = svc.addedDates.filter(ymd => dayName(ymd) !== 'sunday'); }
        svc.extraDates = [];
        for (const [ymd, runs] of swaps) (runs.has(svc) ? svc.extraDates : svc.removedDates).push(ymd);
      }
    }
  }

  function serviceRuns(svc, ymd) {
    if (!svc) return false;
    if (svc.removedDates.includes(ymd)) return false;
    // Kept apart from addedDates, which serviceOnDays reads as a weekly pattern.
    if (svc.extraDates && svc.extraDates.includes(ymd)) return true;
    if (svc.addedDates.includes(ymd)) return true;
    if (svc.startDate && ymd < svc.startDate) return false;
    if (svc.endDate && ymd > svc.endDate) return false;
    return !!svc[dayName(ymd)];
  }

  /* For the weekday/Saturday/Sunday timetable in a stop popup. Some feeds
     (GoPasco) set no weekday flags and list every service date instead. */
  function serviceOnDays(svc, days, today) {
    if (!svc) return false;
    if (DAYS.some(d => svc[d])) return days.some(d => svc[d]);
    return svc.addedDates.some(ymd => ymd >= today && days.includes(dayName(ymd)));
  }

  /* A trip's arrival at its LAST stop is not a bus anyone can board. First and
     last time of every trip, worked out once per dataset. */
  const spans = new WeakMap();
  function tripSpans(data) {
    let map = spans.get(data);
    if (map) return map;
    spans.set(data, map = new Map());
    for (const stop of Object.values(data.stops)) {
      for (const route of stop.routes) {
        for (const a of route.arrivals) {
          const s = map.get(a[0]);
          if (!s) map.set(a[0], [a[3], a[3]]);
          else { s[0] = Math.min(s[0], a[3]); s[1] = Math.max(s[1], a[3]); }
        }
      }
    }
    return map;
  }
  function boardable(data, a) {
    const s = tripSpans(data).get(a[0]);
    return !s || s[0] === s[1] || a[3] < s[1];
  }

  /* Every scheduled departure at a stop on one service date. */
  function departuresOn(data, stop, ymd) {
    const seen = new Set(), out = [];
    for (const route of stop.routes) {
      for (const a of route.arrivals) {
        const serviceId = data.stringPool[a[1]], headsign = data.stringPool[a[2]], minutes = Math.floor(a[3]);
        if (!serviceRuns(data.services[serviceId], ymd) || !boardable(data, a)) continue;
        const key = route.routeId + '|' + minutes + '|' + headsign;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ route, headsign, minutes, estimated: a[4] === 1, tripId: data.stringPool[a[0]] });
      }
    }
    return out.sort((a, b) => a.minutes - b.minutes);
  }

  /* Next departures from `now`, including yesterday's after-midnight trips,
     looking up to a week ahead. `wait` is minutes from now. */
  function nextDepartures(data, stop, now, limit = 4, useLive = true) {
    const out = [];
    for (let day = -1; day <= 7; day++) {
      const ymd = addDays(now.ymd, day);
      for (const d of departuresOn(data, stop, ymd)) {
        const wait = day * 1440 + d.minutes - now.minutes;
        // data.live (see bus-adapt.js) knows how late some of today's trips are.
        const live = day === 0 && useLive && data.live && data.live.get(d.tripId);
        const at = live ? live.trip.times[live.pattern.stops.findIndex(s => s.id === stop.id)] : undefined;
        if (at === undefined) { if (wait >= 0) out.push({ ...d, wait }); continue; }
        const passed = live.along(stop.id);
        if (passed) { if (wait >= 0) out.push({ ...d, wait, passed: true }); continue; }
        const real = Math.floor(live.expected(at) - now.minutes);
        if (real >= 0) out.push({ ...d, wait: real, late: Math.round(live.delay), shifted: real - wait });
      }
      // day+1 can't add anything earlier than what a full day already holds.
      if (day >= 0 && out.length >= limit) break;
    }
    return out.sort((a, b) => a.wait - b.wait).slice(0, limit);
  }

  /* state: relax (time to spare) | soon | now | miss (can't walk there in time) */
  function advise(wait, walk, estimated) {
    const leaveIn = wait - walk - (estimated ? EST_BUFFER_MIN : BUFFER_MIN);
    if (wait < walk) return { state: 'miss', leaveIn };
    if (leaveIn <= 0) return { state: 'now', leaveIn: 0 };
    return { state: leaveIn <= 5 ? 'soon' : 'relax', leaveIn };
  }

  /* Minutes ahead to send a closed-app buzz: time to walk there and be early,
     never less than the usual 3. */
  const leadMinutes = (walk, estimated) => Math.max(ARRIVING_MIN, walk + (estimated ? EST_BUFFER_MIN : BUFFER_MIN));

  /* When buses come to this stop on one date: first, last, typical gap. */
  function dayPattern(data, stop, ymd) {
    const deps = departuresOn(data, stop, ymd);
    const times = [...new Set(deps.map(d => d.minutes))];
    if (!times.length) return null;
    const gaps = times.slice(1).map((m, i) => m - times[i]).sort((a, b) => a - b);
    // A gap only means something for one route going one way.
    const mixed = new Set(deps.map(d => d.route.routeId + '|' + d.headsign)).size > 1;
    const est = m => deps.some(d => d.minutes === m && d.estimated);
    return { first: times[0], last: times[times.length - 1], count: times.length,
      firstEstimated: est(times[0]), lastEstimated: est(times[times.length - 1]),
      gap: gaps.length && !mixed ? gaps[Math.floor(gaps.length / 2)] : null };
  }

  /* closest: nearest stop of any kind. timed: nearest stops that publish
     times (many Hernando stops don't). null if nothing within MAX_MILES. */
  function nearby(data, loc, n = 3) {
    const all = Object.values(data.stops)
      .filter(s => s.lat != null && s.lon != null && s.routes.length) // 41 Hernando stops have no bus
      .map(stop => ({ stop, miles: miles(loc, { lat: stop.lat, lng: stop.lon }) }))
      .filter(x => x.miles <= MAX_MILES)
      .sort((a, b) => a.miles - b.miles);
    if (!all.length) return null;
    for (const x of all) x.walk = walkMinutes(x.miles);
    return { closest: all[0], timed: all.filter(x => x.stop.routes.some(r => r.arrivals.some(a => boardable(data, a)))).slice(0, n) };
  }

  /* The one bus worth a notification right now: the soonest catchable bus at a
     nearby stop whose leave time has arrived or is within 5 minutes. */
  function dueAlert(data, loc, now) {
    const found = nearby(data, loc);
    if (!found) return null;
    let best = null;
    for (const { stop, walk } of found.timed) {
      if (walk > ALERT_WALK_MIN) continue;
      const dep = nextDepartures(data, stop, now, 40).find(d => d.wait >= walk);
      if (!dep) continue;
      const advice = advise(dep.wait, walk, dep.estimated);
      if (advice.state !== 'now' && advice.state !== 'soon') continue;
      if (best && best.dep.wait <= dep.wait) continue;
      // The key names the route and direction; `total` says which bus.
      const total = now.minutes + dep.wait - (dep.shifted || 0); // the scheduled minute: same bus, same key
      const key = [addDays(now.ymd, Math.floor(total / 1440)), dep.route.routeId, dep.headsign].join('|');
      best = { stop, walk, dep, advice, key, total };
    }
    return best;
  }

  /* False if this bus was already announced. The same bus passes neighbouring
     stops a few minutes apart, so times within 15 minutes count as one.
     Records it in `sent` (a Map) when new. */
  function isNewAlert(sent, due) {
    const times = sent.get(due.key) || [];
    if (times.some(t => Math.abs(t - due.total) < 15)) return false;
    sent.set(due.key, [...times, due.total]);
    return true;
  }

  /* Every stop of every trip, worked out once per dataset: the panel asks
     for several trips every few seconds. */
  const tripIndex = new WeakMap();
  function tripStops(data, tripId) {
    let map = tripIndex.get(data);
    if (!map) {
      tripIndex.set(data, map = new Map());
      for (const stop of Object.values(data.stops)) {
        for (const route of stop.routes) {
          for (const a of route.arrivals) {
            const id = data.stringPool[a[0]];
            if (!map.has(id)) map.set(id, []);
            map.get(id).push([stop, a]);
          }
        }
      }
    }
    return map.get(tripId) || [];
  }

  /* Where this bus goes after `stopId`: later stops on the same trip. */
  function tripAhead(data, dep, stopId) {
    return inOrder(data, dep.tripId, tripStops(data, dep.tripId), x => x[0].id, x => x[1][3])
      .filter(([stop, a]) => stop.id !== stopId && a[3] >= dep.minutes)
      .map(([stop, a]) => ({ name: stop.name, minutes: Math.floor(a[3]), estimated: a[4] === 1 }));
  }

  /* One trip's calls in the agency's own stop order. Sorting by time alone
     flips stops due in the same minute. */
  const orderCache = new WeakMap();
  function inOrder(data, tripId, calls, idOf, minuteOf) {
    const byTime = calls.slice().sort((a, b) => minuteOf(a) - minuteOf(b));
    if (!data.orders || !data.tripOrders) return byTime;
    if (!orderCache.has(data)) {
      const m = new Map();
      for (let i = 0; i < data.tripOrders.length; i += 2) m.set(data.stringPool[data.tripOrders[i]], data.orders[data.tripOrders[i + 1]]);
      orderCache.set(data, m);
    }
    const waiting = new Map(); // a trip can call at one stop twice
    for (const c of byTime) { const id = idOf(c); if (!waiting.has(id)) waiting.set(id, []); waiting.get(id).push(c); }
    const out = [];
    for (const id of orderCache.get(data).get(tripId) || []) { const q = waiting.get(id); if (q && q.length) out.push(q.shift()); }
    return out.length === calls.length ? out : byTime;
  }

  /* A few stops spread along the way, always ending with the last one. */
  function highlights(ahead, n = 4) {
    if (ahead.length <= n) return ahead;
    return Array.from({ length: n }, (_, i) => ahead[Math.round((i + 1) * ahead.length / n) - 1]);
  }

  /* Buses due at the closest stop within ARRIVING_MIN minutes. */
  function arriving(data, loc, now) {
    const found = nearby(data, loc, 1);
    const near = found && found.timed[0];
    if (!near || near.walk > ALERT_WALK_MIN) return [];
    return nextDepartures(data, near.stop, now, 10)
      .filter(dep => dep.wait <= ARRIVING_MIN)
      .map(dep => {
        const total = now.minutes + dep.wait - (dep.shifted || 0);
        const key = ['soon', addDays(now.ymd, Math.floor(total / 1440)), dep.route.routeId, dep.headsign].join('|');
        return { stop: near.stop, walk: near.walk, dep, key, total };
      });
  }

  /* The next week of departures at one stop, each with its real moment in
     epoch seconds, for the server to buzz ahead of. */
  function upcoming(data, stop, date, limit = 120) {
    const tz = data.agencyTimezone, now = nowInZone(date, tz);
    const base = Math.floor(date.getTime() / 60000) * 60;
    return nextDepartures(data, stop, now, limit, false).map(dep => {
      let at = base + dep.wait * 60;
      // Wall-clock arithmetic is an hour out across a daylight-saving change.
      const off = (nowInZone(new Date(at * 1000), tz).minutes - (now.minutes + dep.wait) % 1440 + 2160) % 1440 - 720;
      return { dep, at: at - off * 60 };
    });
  }

  /* Live buses on routes that serve a stop within walking distance, nearest
     first. `track` (a Map the caller keeps) remembers each bus between calls,
     to tell closer from away and to buzz once per visit. `buzz` is 'area' or
     'here' only on the call where a bus getting closer first crosses that
     line. The feed has no trip or direction, so a bus may be going the other
     way; `eta` is a rough guess and only set while it gets closer. */
  function liveNear(data, loc, buses, routeOf, track, nowMs) {
    const found = nearby(data, loc, Infinity);
    const stopFor = new Map(); // routeId -> nearest walkable stop
    for (const x of found ? found.timed : []) {
      if (x.walk > ALERT_WALK_MIN) break;
      for (const r of x.stop.routes) {
        if (!stopFor.has(r.routeId) && r.arrivals.some(a => boardable(data, a))) stopFor.set(r.routeId, x);
      }
    }
    const out = [];
    for (const bus of buses) {
      const route = routeOf(bus);
      const near = route && stopFor.get(route.id);
      if (!near || !Number.isFinite(bus.lat) || !Number.isFinite(bus.lon)) continue;
      const at = { lat: bus.lat, lng: bus.lon }, mi = miles(loc, at);
      if (mi > MAX_MILES) continue;
      // The route is part of the key: a bus that changes route starts over.
      const key = [bus.agencyId, bus.busId, route.id].join('|');
      let t = track.get(key);
      if (!t) track.set(key, t = { at, movedAt: nowMs, trend: 'new', stage: 0 });
      else if (miles(t.at, at) > MOVED_MILES) {
        t.trend = mi < miles(loc, t.at) ? 'closer' : 'away';
        t.at = at;
        t.movedAt = nowMs;
      } else if (nowMs - t.movedAt > PARKED_MS) t.trend = 'still';
      t.seen = nowMs;
      if (mi > RESET_MILES) t.stage = 0;
      const stage = mi <= HERE_MILES ? 2 : mi <= AREA_MILES ? 1 : 0;
      let buzz = null;
      if (t.trend === 'closer' && stage > t.stage) { t.stage = stage; buzz = stage === 2 ? 'here' : 'area'; }
      out.push({ key, route, stop: near.stop, walk: near.walk, miles: mi, trend: t.trend, buzz,
        eta: t.trend === 'closer' ? Math.max(1, Math.round(mi * DETOUR / LIVE_MPH * 60)) : null });
    }
    for (const [key, t] of track) if (nowMs - t.seen > 600000) track.delete(key);
    return out.sort((a, b) => a.miles - b.miles);
  }

  const api = { miles, walkMinutes, nowInZone, addDays, serviceRuns, serviceOnDays,
    departuresOn, nextDepartures, advise, dayPattern, nearby, dueAlert, isNewAlert, arriving, tripAhead, inOrder, highlights, upcoming, liveNear, leadMinutes, applyHolidays };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BusNext = api;
})(this);
