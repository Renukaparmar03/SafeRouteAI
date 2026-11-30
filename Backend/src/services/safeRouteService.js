/**
 * Mid-journey safer-route suggestions.
 *
 * When a user on an active journey enters a HIGH or MEDIUM risk zone, we look
 * for a route from their current position to the trip destination that spends
 * less distance inside risk zones than the rest of their current route. The
 * suggestion is stored on the trip and only replaces selectedRoute once the
 * user accepts it. Each zone is handled at most once per trip.
 */
import * as turf from '@turf/turf';
import Trip from '../models/Trip.js';
import { getDirections } from './mapService.js';
import { scoreSingleRoute } from './routeAnalysisService.js';
import { notifyUser } from './notificationService.js';
import { emitToUser } from '../sockets/socketEmitter.js';
import { formatDistance, formatDuration, simplifyLine } from '../utils/geoUtils.js';
import { serializeRouteSuggestion } from '../utils/serializers.js';

export const SUGGEST_FOR_LEVELS = ['HIGH', 'MEDIUM'];
const SUGGESTION_TTL_MS = 10 * 60 * 1000;
// Metres inside a zone count by its level: a metre in a HIGH zone is twice as bad as in a MEDIUM one.
const EXPOSURE_WEIGHT = { HIGH: 1, MEDIUM: 0.5, LOW: 0 };
const SAMPLE_STEP_METERS = 25;
const MAX_SAMPLES = 2000;
// A suggestion must avoid at least this many weighted metres of risk zone…
const MIN_EXPOSURE_GAIN_METERS = 100;
// …or, with no more exposure, score at least this much better.
const MIN_SCORE_GAIN = 5;
// Detours longer than this are not offered: baseline × 1.6 + 5 min.
const MAX_DURATION_RATIO = 1.6;
const MAX_EXTRA_SECONDS = 5 * 60;
// Via-points sit this far outside the zone edge so the router passes around it.
const DETOUR_MARGIN_METERS = 300;
// When routing fails (the free OSRM server times out now and then), retry later.
const RETRY_AFTER_MS = 60 * 1000;
const MAX_ATTEMPTS = 3;
// tripId:zoneId -> { attempts, retryAt }. Lost on restart, which only allows an earlier retry.
const failedChecks = new Map();

/** Weighted metres of a route that lie inside the risk zones it passes through. */
const exposureMeters = (geometry, zones) => {
  const through = zones.filter((z) => z.intersects && EXPOSURE_WEIGHT[z.riskLevel] > 0 && z.geometry);
  if (!through.length) return 0;
  const line = turf.lineString(geometry.coordinates);
  const length = turf.length(line, { units: 'meters' });
  if (!length) return 0;
  const samples = Math.min(Math.ceil(length / SAMPLE_STEP_METERS), MAX_SAMPLES);
  const step = length / samples;
  let total = 0;
  for (let i = 0; i < samples; i += 1) {
    const pt = turf.along(line, (i + 0.5) * step, { units: 'meters' });
    let weight = 0;
    through.forEach((z) => {
      if (turf.booleanPointInPolygon(pt, z.geometry)) weight = Math.max(weight, EXPOSURE_WEIGHT[z.riskLevel]);
    });
    total += weight * step;
  }
  return Math.round(total);
};

/**
 * Metres the user still travels inside `zoneGeometry` when following `geometry`
 * from their actual position (which may be off the road line, e.g. inside a campus).
 */
const exitDistanceMeters = (from, geometry, zoneGeometry) => {
  const coords = [[from.longitude, from.latitude], ...(geometry?.coordinates || [])];
  if (coords.length < 2) return null;
  const line = turf.lineString(coords);
  const length = turf.length(line, { units: 'meters' });
  for (let d = 0; d <= length; d += 10) {
    if (!turf.booleanPointInPolygon(turf.along(line, d, { units: 'meters' }), zoneGeometry)) return Math.round(d);
  }
  return Math.round(length); // Destination is inside the zone.
};

/** The part of a route still ahead of the user, with its duration pro-rated by length. */
const remainingRoute = (route, lat, lng) => {
  const coords = route?.geometry?.coordinates;
  if (!coords || coords.length < 2) return null;
  const line = turf.lineString(coords);
  const total = turf.length(line, { units: 'meters' });
  const sliced = turf.lineSlice(turf.point([lng, lat]), turf.point(coords[coords.length - 1]), line);
  if (sliced.geometry.coordinates.length < 2) return null;
  const length = turf.length(sliced, { units: 'meters' });
  const ratio = total > 0 ? length / total : 1;
  return {
    geometry: sliced.geometry,
    distance: Math.round(length),
    duration: Math.round((route.duration || 0) * ratio),
  };
};

/** Two points beside the zone, perpendicular to the direction of travel, to route around it. */
const detourViaPoints = (zone, from, destination) => {
  const center = zone.center?.latitude != null
    ? turf.point([zone.center.longitude, zone.center.latitude])
    : turf.centroid(turf.feature(zone.geometry));
  const ring = zone.geometry.type === 'MultiPolygon' ? zone.geometry.coordinates[0][0] : zone.geometry.coordinates[0];
  const radius = Math.max(...ring.map((c) => turf.distance(center, turf.point(c), { units: 'meters' })));
  const bearing = turf.bearing(turf.point([from.longitude, from.latitude]), turf.point([destination.longitude, destination.latitude]));
  return [-90, 90].map((turn) => {
    const [longitude, latitude] = turf.destination(center, (radius + DETOUR_MARGIN_METERS) / 1000, bearing + turn, {
      units: 'kilometers',
    }).geometry.coordinates;
    return { latitude, longitude };
  });
};

const evaluate = async (route, weather) => {
  const geometry = route.geometry.coordinates.length > 2 ? simplifyLine(route.geometry) : route.geometry;
  const scored = await scoreSingleRoute({
    route: { geometry, distance: route.distance, duration: route.duration },
    originWeather: weather,
    destinationWeather: weather,
    departureTime: new Date(),
  });
  return { ...route, geometry, scored, exposure: exposureMeters(geometry, scored.zones) };
};

/**
 * Candidate routes from the current position: direct alternatives plus detours around the zone.
 * Requested one after another (not in parallel) to stay polite to the free public OSRM server;
 * this runs in the background, so the extra latency is not felt.
 */
const candidateRoutes = async ({ from, destination, travelMode, zone }) => {
  const requests = [
    () => getDirections({ from, destination, travelMode, steps: true }),
    ...detourViaPoints(zone, from, destination).map((via) => () =>
      getDirections({ from, destination, via: [via], travelMode, steps: true })
    ),
  ];
  const all = [];
  const errors = [];
  for (const request of requests) {
    try {
      all.push(...(await request()));
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (!all.length) throw new Error(errors.join(' | ') || 'No route found');
  return { all };
};

const zoneInfo = (zone) => ({ id: zone.id, name: zone.name, riskLevel: zone.riskLevel, isDemo: Boolean(zone.isDemo) });

/**
 * Pure decision step (no side effects): compares the rest of the current route
 * with candidate routes from `from` and picks the one with the least risk-zone
 * exposure. `improved` is false when nothing is meaningfully safer.
 */
export const planSaferRoute = async ({ from, destination, travelMode, zone, currentRoute, weather }) => {
  const candidates = await candidateRoutes({ from, destination, travelMode, zone });
  const evaluated = await Promise.all(candidates.all.map((route) => evaluate(route, weather)));

  // Baseline: what is left of the current route, or (when the trip has none) the
  // first direct route — direct routes come first in `candidates.all`.
  const current = remainingRoute(currentRoute, from.latitude, from.longitude);
  const baseline = current ? await evaluate(current, weather) : evaluated[0];

  const maxDuration = baseline.duration * MAX_DURATION_RATIO + MAX_EXTRA_SECONDS;
  const best = evaluated
    .filter((r) => r.duration <= maxDuration)
    .sort((a, b) => a.exposure - b.exposure || b.scored.score - a.scored.score || a.duration - b.duration)[0];

  const improved = Boolean(
    best &&
      best !== baseline &&
      (best.exposure <= baseline.exposure - MIN_EXPOSURE_GAIN_METERS ||
        (best.exposure <= baseline.exposure && best.scored.score >= baseline.scored.score + MIN_SCORE_GAIN))
  );
  const exitMeters = exitDistanceMeters(from, baseline.geometry, zone.geometry);
  return { baseline, candidates: evaluated, best, improved, maxDuration, exitMeters };
};

/**
 * Looks for a safer route after the user entered `zone`. Runs at most once per
 * zone per trip; the outcome is pushed to the user over 'journey:safe-route'.
 */
export const maybeSuggestSaferRoute = async ({ user, trip, latitude, longitude, zone, alertId, weather }) => {
  if (!zone?.geometry || !SUGGEST_FOR_LEVELS.includes(zone.riskLevel)) return null;
  if (trip.suggestedZoneIds?.some((id) => id.toString() === zone.id)) return null;
  const failureKey = `${trip._id}:${zone.id}`;
  const failed = failedChecks.get(failureKey);
  if (failed && Date.now() < failed.retryAt) return null;

  // Atomic claim so concurrent location updates never compute this twice.
  const claim = await Trip.updateOne(
    { _id: trip._id, status: 'active', suggestedZoneIds: { $ne: zone.id } },
    { $addToSet: { suggestedZoneIds: zone.id } }
  );
  if (!claim.modifiedCount) return null;

  const tripId = trip._id.toString();
  const from = { latitude, longitude };
  const emit = (payload) => emitToUser(user._id, 'journey:safe-route', { tripId, zone: zoneInfo(zone), ...payload });
  // Non-"available" outcomes are stored on the trip too, so they survive a reload
  // instead of living only in a one-shot socket event.
  // `reason` is kept for diagnosis only and never sent to the client.
  const recordOutcome = async (status, message, extra = {}, reason) => {
    await Trip.updateOne(
      { _id: trip._id, status: 'active' },
      {
        $set: {
          routeCheck: { status, message, zoneId: zone.id, zoneName: zone.name, zoneRiskLevel: zone.riskLevel, ...extra, reason, createdAt: new Date() },
        },
      }
    );
    emit({ status, message, ...extra });
  };

  let plan;
  try {
    plan = await planSaferRoute({
      from,
      destination: trip.destination,
      travelMode: trip.travelMode,
      zone,
      currentRoute: trip.selectedRoute,
      weather,
    });
  } catch (error) {
    const attempts = (failed?.attempts || 0) + 1;
    console.warn(`[safe-route] Routing failed for trip ${tripId} (attempt ${attempts}/${MAX_ATTEMPTS}): ${error.message}`);
    if (attempts < MAX_ATTEMPTS) {
      // Release the claim so a later location update in this zone tries again.
      failedChecks.set(failureKey, { attempts, retryAt: Date.now() + RETRY_AFTER_MS });
      await Trip.updateOne({ _id: trip._id }, { $pull: { suggestedZoneIds: zone.id } });
    } else {
      failedChecks.delete(failureKey);
    }
    await recordOutcome(
      'unavailable',
      attempts < MAX_ATTEMPTS
        ? 'Could not check for a safer route right now; trying again in a minute. Stay alert and keep moving.'
        : 'Could not check for a safer route. Stay alert, stay on main roads, and use SOS if you feel unsafe.',
      {},
      error.message
    );
    return null;
  }
  failedChecks.delete(failureKey);

  const { baseline, best, improved, exitMeters } = plan;
  if (!improved) {
    const exitText = formatDistance(exitMeters);
    const exit = { exitMeters, exitText };
    // Nothing beats the current route. If it also leaves the risk areas quickly,
    // that is the safe route — say so instead of "no safer route found".
    if (baseline.exposure < MIN_EXPOSURE_GAIN_METERS) {
      await recordOutcome(
        'current',
        exitText
          ? `Your current route is already the safest way. It takes you out of ${zone.name} in about ${exitText} — keep following the blue route.`
          : `Your current route is already the safest way out of ${zone.name}. Keep following the blue route.`,
        exit
      );
    } else {
      await recordOutcome(
        'none',
        `No safer route found from here.${exitText ? ` You will be out of ${zone.name} in about ${exitText}.` : ''} Stay on main roads, stay alert, and use SOS if you feel unsafe.`,
        exit
      );
    }
    return null;
  }

  const extraSeconds = Math.round(best.duration - baseline.duration);
  const comparison = {
    current: { safetyScore: baseline.scored.score, duration: baseline.duration, distance: baseline.distance, exposureMeters: baseline.exposure },
    suggested: { safetyScore: best.scored.score, duration: best.duration, distance: best.distance, exposureMeters: best.exposure },
    extraSeconds,
    extraText: extraSeconds > 30 ? `+${formatDuration(extraSeconds)}` : extraSeconds < -30 ? `${formatDuration(-extraSeconds)} faster` : 'about the same time',
    avoidedMeters: Math.max(baseline.exposure - best.exposure, 0),
    avoidedText: formatDistance(Math.max(baseline.exposure - best.exposure, 0)),
  };

  const now = new Date();
  const suggestion = {
    route: {
      summary: best.summary,
      geometry: best.geometry,
      distance: best.distance,
      duration: best.duration,
      steps: best.steps || [],
      profile: best.profile,
      safetyScore: best.scored.score,
      riskLevel: best.scored.riskLevel,
      factors: best.scored.factors,
      recommendation: best.scored.recommendation,
      riskZoneIds: best.scored.zones.map((z) => z.id),
    },
    zoneId: zone.id,
    zoneName: zone.name,
    zoneRiskLevel: zone.riskLevel,
    alertId: alertId || undefined,
    comparison,
    createdAt: now,
    expiresAt: new Date(now.getTime() + SUGGESTION_TTL_MS),
  };

  const updated = await Trip.findOneAndUpdate(
    { _id: trip._id, status: 'active' },
    { $set: { routeSuggestion: suggestion }, $unset: { routeCheck: 1 } },
    { new: true }
  );
  if (!updated) return null; // Journey ended while we were routing.

  const serialized = serializeRouteSuggestion(updated.routeSuggestion, updated._id);
  emit({ status: 'available', suggestion: serialized });
  await notifyUser(user._id, {
    title: 'Safer route available',
    message: `A route avoiding ${zone.name} is ready (${comparison.extraText}). Open Live Tracking to switch.`,
    type: 'TRIP_UPDATE',
    severity: zone.riskLevel === 'HIGH' ? 'HIGH' : 'MEDIUM',
    data: { tripId, suggestionId: serialized.id, riskZoneId: zone.id },
  });
  return serialized;
};
