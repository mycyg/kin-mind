/**
 * Offline solar and lunar astronomy: positions, phases, and the events of one
 * local calendar day. Low-precision series, good to a few minutes. No network,
 * no dependencies; runs unchanged in browsers and in Node (type stripping).
 *
 * Conventions: instants are Unix epoch milliseconds, altitudes and azimuths are
 * degrees, azimuth 0 is south and west is positive.
 */

export interface HorizontalCoords {
  /** Degrees above the horizon. */
  alt: number;
  /** Degrees from south, west positive. */
  az: number;
}

export type MoonPhaseSlug =
  | 'new'
  | 'waxing_crescent'
  | 'first_quarter'
  | 'waxing_gibbous'
  | 'full'
  | 'waning_gibbous'
  | 'last_quarter'
  | 'waning_crescent';

export interface MoonPhaseInfo {
  /** Illuminated fraction of the disc, in [0, 1]. */
  lit: number;
  /** Cycle position in [0, 1): 0 is new moon, 0.5 is full moon. */
  phase: number;
  phaseName: MoonPhaseSlug;
  /** Illuminated percentage rounded to one decimal, in [0, 100]. */
  illuminationPct: number;
  /** Illuminated percentage rounded to the nearest multiple of 5. */
  illuminationStep5: number;
}

/**
 * The arc a body is on. `rose`, `sets` and `rises` are null when no crossing
 * happens inside the bounded search window (polar day, polar night, or a
 * circumpolar moon). `f` is the elapsed fraction of the arc, in [0, 1].
 */
export type BodyArc =
  | { up: true; rose: number | null; sets: number | null; f: number }
  | { up: false; rises: number | null };

export interface LocalDayBounds {
  year: number;
  /** 1-12. */
  month: number;
  day: number;
  /** First instant of the local date. */
  startMs: number;
  /** First instant after the local date. */
  endMs: number;
  /** The time zone resolved by Intl, or 'UTC' if the input was invalid. */
  tz: string;
}

export interface TimeSpan {
  startMs: number;
  endMs: number;
}

export type PolarState = 'normal' | 'polar_day' | 'polar_night';

/**
 * Every rise, set, dawn and dusk is an event that happens inside the local
 * calendar day, or null if that day has none. Where the sun sets after local
 * midnight, the day's sunset is therefore the early-morning one and precedes
 * its sunrise.
 */
export interface AstronomySnapshot {
  lat: number;
  lon: number;
  tz: string;
  nowMs: number;
  /** [year, month 1-12, day] in `tz`. */
  localDate: [number, number, number];
  /** Fractional local hour in [0, 24). */
  localHour: number;

  sun: HorizontalCoords;
  moon: HorizontalCoords & MoonPhaseInfo & { lean: number; up: boolean };
  sunUp: boolean;

  sunriseMs: number | null;
  sunsetMs: number | null;
  sunriseHm: string | null;
  sunsetHm: string | null;

  civilDawnMs: number | null;
  civilDuskMs: number | null;
  civilDawnHm: string | null;
  civilDuskHm: string | null;

  goldenHourMorning: TimeSpan | null;
  goldenHourEvening: TimeSpan | null;

  solarNoonMs: number;
  solarNoonAlt: number;

  polarState: PolarState;
  daylightMinutes: number;

  moonriseMs: number | null;
  moonsetMs: number | null;
  moonriseHm: string | null;
  moonsetHm: string | null;
  moonVisibleTonight: boolean;
}

const { sin, cos, tan, asin, acos, atan2, PI } = Math;

const RAD = PI / 180;
const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const OBLIQUITY = 23.4397 * RAD;

const SUN_HORIZON_DEG = -0.833;
const CIVIL_TWILIGHT_DEG = -6;
const GOLDEN_HOUR_TOP_DEG = 6;
const MOON_HORIZON_DEG = 0.133;
const MIN_VISIBLE_LIT = 0.02;

const SCAN_STEP_MS = 5 * MINUTE_MS;
/** Halvings of one scan step: 5 min / 2^24 is far below a millisecond. */
const BISECTIONS = 24;
/** Thirdings of two scan steps: 10 min * (2/3)^40 is below a millisecond. */
const TURN_ITERATIONS = 40;

/** Widest instant a Date can hold, less the margin the day scan needs. */
const MAX_NOW_MS = 8.64e15 - 3 * DAY_MS;

const PHASE_SLUGS: readonly MoonPhaseSlug[] = [
  'new',
  'waxing_crescent',
  'first_quarter',
  'waxing_gibbous',
  'full',
  'waning_gibbous',
  'last_quarter',
  'waning_crescent',
];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/* Ephemeris */

interface Equatorial {
  /** Right ascension, radians. */
  ra: number;
  /** Declination, radians. */
  dec: number;
  /** Distance, km. */
  dist: number;
}

type Body = (days: number) => Equatorial;

function daysSinceJ2000(timeMs: number): number {
  return timeMs / DAY_MS - 0.5 + 2440588 - 2451545;
}

function fromEcliptic(l: number, b: number, dist: number): Equatorial {
  return {
    ra: atan2(sin(l) * cos(OBLIQUITY) - tan(b) * sin(OBLIQUITY), cos(l)),
    dec: asin(clamp(sin(b) * cos(OBLIQUITY) + cos(b) * sin(OBLIQUITY) * sin(l), -1, 1)),
    dist,
  };
}

const sunBody: Body = (d) => {
  const m = RAD * (357.5291 + 0.98560028 * d);
  const longitude =
    m + RAD * (1.9148 * sin(m) + 0.02 * sin(2 * m) + 0.0003 * sin(3 * m) + 102.9372) + PI;
  return fromEcliptic(longitude, 0, 149598000);
};

const moonBody: Body = (d) => {
  const l = RAD * (218.316 + 13.176396 * d);
  const m = RAD * (134.963 + 13.064993 * d);
  const f = RAD * (93.272 + 13.22935 * d);
  return fromEcliptic(l + RAD * 6.289 * sin(m), RAD * 5.128 * sin(f), 385001 - 20905 * cos(m));
};

function hourAngle(d: number, lon: number, ra: number): number {
  return RAD * (280.16 + 360.9856235 * d) + RAD * lon - ra;
}

function horizontalAt(body: Body, timeMs: number, lat: number, lon: number): HorizontalCoords {
  const d = daysSinceJ2000(timeMs);
  const c = body(d);
  const h = hourAngle(d, lon, c.ra);
  const p = RAD * lat;
  // The clamp absorbs rounding when the body is at the zenith or nadir.
  const sinAlt = clamp(sin(p) * sin(c.dec) + cos(p) * cos(c.dec) * cos(h), -1, 1);
  return {
    alt: asin(sinAlt) / RAD,
    az: atan2(sin(h), cos(h) * sin(p) - tan(c.dec) * cos(p)) / RAD,
  };
}

/** Position angle of the moon's bright limb, radians. Negative while waxing. */
function brightLimbAngle(s: Equatorial, m: Equatorial): number {
  return atan2(
    cos(s.dec) * sin(s.ra - m.ra),
    sin(s.dec) * cos(m.dec) - cos(s.dec) * sin(m.dec) * cos(s.ra - m.ra),
  );
}

export function sunAt(timeMs: number, lat = 0, lon = 0): HorizontalCoords {
  return horizontalAt(sunBody, timeMs, lat, lon);
}

export function moonAt(timeMs: number, lat = 0, lon = 0): HorizontalCoords {
  return horizontalAt(moonBody, timeMs, lat, lon);
}

/**
 * Which way the lit side of the moon leans as seen from that place: radians
 * from straight up, towards the left. Not normalized to a single turn.
 */
export function moonLean(timeMs: number, lat = 0, lon = 0): number {
  const d = daysSinceJ2000(timeMs);
  const m = moonBody(d);
  const p = RAD * lat;
  const h = hourAngle(d, lon, m.ra);
  const parallactic = atan2(sin(h), tan(p) * cos(m.dec) - sin(m.dec) * cos(h));
  return brightLimbAngle(sunBody(d), m) - parallactic;
}

export function moonPhase(timeMs: number): MoonPhaseInfo {
  const d = daysSinceJ2000(timeMs);
  const s = sunBody(d);
  const m = moonBody(d);
  const elongation = acos(
    clamp(sin(s.dec) * sin(m.dec) + cos(s.dec) * cos(m.dec) * cos(s.ra - m.ra), -1, 1),
  );
  const incidence = atan2(s.dist * sin(elongation), m.dist - s.dist * cos(elongation));
  const side = brightLimbAngle(s, m) < 0 ? -1 : 1;

  const lit = (1 + cos(incidence)) / 2;
  const cycle = 0.5 + (0.5 * incidence * side) / PI;
  // An exact conjunction evaluates to 1, which is the same instant as 0.
  const phase = cycle >= 1 ? 0 : cycle;

  return {
    lit,
    phase,
    phaseName: PHASE_SLUGS[Math.round(phase * 8) % 8] ?? 'new',
    illuminationPct: Math.round(lit * 1000) / 10,
    illuminationStep5: clamp(Math.round((lit * 100) / 5) * 5, 0, 100),
  };
}

/* Altitude tracks and threshold crossings */

type AltitudeAt = (timeMs: number) => number;

interface TrackPoint {
  t: number;
  alt: number;
}

type Leg = readonly [from: TrackPoint, to: TrackPoint];

/**
 * Altitude sampled over a time range. The refined turning points are samples
 * too, so altitude is monotonic along each leg: a leg crosses a threshold at
 * most once, and even an arc shorter than the scan step is not missed.
 */
interface Track {
  altitudeAt: AltitudeAt;
  points: TrackPoint[];
  legs: Leg[];
}

/** Ternary search for the extremum bracketed by two instants. */
function refineTurn(altitudeAt: AltitudeAt, loMs: number, hiMs: number, sign: 1 | -1): number {
  let lo = loMs;
  let hi = hiMs;
  for (let i = 0; i < TURN_ITERATIONS; i++) {
    const third = (hi - lo) / 3;
    const a = lo + third;
    const b = hi - third;
    if (sign * altitudeAt(a) < sign * altitudeAt(b)) lo = a;
    else hi = b;
  }
  return Math.round((lo + hi) / 2);
}

function trackAltitude(altitudeAt: AltitudeAt, startMs: number, endMs: number): Track {
  const sample = (t: number): TrackPoint => ({ t, alt: altitudeAt(t) });
  const steps = Math.max(1, Math.ceil((endMs - startMs) / SCAN_STEP_MS));
  // Index -1 and steps + 1 lie one step outside the range, so that a turning
  // point next to either end is bracketed as well.
  const timeOf = (i: number): number =>
    i < steps ? startMs + i * SCAN_STEP_MS : endMs + (i - steps) * SCAN_STEP_MS;

  const points: TrackPoint[] = [];
  let before = sample(timeOf(-1));
  let here = sample(timeOf(0));
  for (let i = 0; i <= steps; i++) {
    const after = sample(timeOf(i + 1));
    points.push(here);
    const peak = here.alt >= before.alt && here.alt > after.alt;
    const trough = here.alt <= before.alt && here.alt < after.alt;
    if (peak || trough) {
      const turnMs = refineTurn(altitudeAt, before.t, after.t, peak ? 1 : -1);
      if (turnMs > startMs && turnMs < endMs) points.push(sample(turnMs));
    }
    before = here;
    here = after;
  }
  points.sort((a, b) => a.t - b.t);

  const legs: Leg[] = [];
  let from: TrackPoint | undefined;
  for (const to of points) {
    if (from !== undefined) legs.push([from, to]);
    from = to;
  }
  return { altitudeAt, points, legs };
}

/** Binary search for the crossing in a leg whose ends straddle the threshold. */
function crossingIn(track: Track, leg: Leg, thresholdDeg: number): number {
  const [from, to] = leg;
  const startsAbove = from.alt > thresholdDeg;
  let near = from.t;
  let far = to.t;
  for (let i = 0; i < BISECTIONS; i++) {
    const mid = (near + far) / 2;
    const midAbove = track.altitudeAt(mid) > thresholdDeg;
    if (midAbove === startsAbove) near = mid;
    else far = mid;
  }
  return Math.round((near + far) / 2);
}

interface Crossings {
  altitudeAt: AltitudeAt;
  rises: number[];
  sets: number[];
}

/** Every upward and downward crossing of the threshold, in time order. */
function crossingsOf(track: Track, thresholdDeg: number): Crossings {
  const rises: number[] = [];
  const sets: number[] = [];
  for (const leg of track.legs) {
    const fromAbove = leg[0].alt > thresholdDeg;
    const toAbove = leg[1].alt > thresholdDeg;
    if (fromAbove === toAbove) continue;
    (toAbove ? rises : sets).push(crossingIn(track, leg, thresholdDeg));
  }
  return { altitudeAt: track.altitudeAt, rises, sets };
}

/** Total milliseconds the track spends above the threshold. */
function timeAbove(track: Track, thresholdDeg: number): number {
  let total = 0;
  for (const leg of track.legs) {
    const [from, to] = leg;
    const fromAbove = from.alt > thresholdDeg;
    const toAbove = to.alt > thresholdDeg;
    if (fromAbove && toAbove) {
      total += to.t - from.t;
    } else if (fromAbove !== toAbove) {
      const crossing = crossingIn(track, leg, thresholdDeg);
      total += toAbove ? to.t - crossing : crossing - from.t;
    }
  }
  return total;
}

/**
 * The spans spent inside an altitude band, split by direction of travel. A body
 * that turns around inside the band ends one span and starts the other there.
 */
function bandPasses(
  track: Track,
  lowDeg: number,
  highDeg: number,
): { rising: TimeSpan[]; falling: TimeSpan[] } {
  const rising: TimeSpan[] = [];
  const falling: TimeSpan[] = [];
  for (const leg of track.legs) {
    const [from, to] = leg;
    const climbs = to.alt > from.alt;
    const bottom = climbs ? from : to;
    const top = climbs ? to : from;
    if (top.alt <= lowDeg || bottom.alt > highDeg) continue;

    const atLow = bottom.alt > lowDeg ? bottom.t : crossingIn(track, leg, lowDeg);
    const atHigh = top.alt > highDeg ? crossingIn(track, leg, highDeg) : top.t;
    const startMs = climbs ? atLow : atHigh;
    const endMs = climbs ? atHigh : atLow;

    const passes = climbs ? rising : falling;
    const last = passes.at(-1);
    if (last !== undefined && last.endMs === startMs) last.endMs = endMs;
    else passes.push({ startMs, endMs });
  }
  const isNonEmpty = (span: TimeSpan): boolean => span.endMs > span.startMs;
  return { rising: rising.filter(isNonEmpty), falling: falling.filter(isNonEmpty) };
}

function arcAt(altitudeAt: AltitudeAt, horizonDeg: number, timeMs: number): BodyArc {
  if (!(altitudeAt(timeMs) > horizonDeg)) {
    const ahead = trackAltitude(altitudeAt, timeMs, timeMs + 1.2 * DAY_MS);
    return { up: false, rises: crossingsOf(ahead, horizonDeg).rises[0] ?? null };
  }
  const windowStart = timeMs - DAY_MS;
  const windowEnd = timeMs + DAY_MS;
  const past = trackAltitude(altitudeAt, windowStart, timeMs);
  const ahead = trackAltitude(altitudeAt, timeMs, windowEnd);
  const rose = crossingsOf(past, horizonDeg).rises.at(-1) ?? null;
  const sets = crossingsOf(ahead, horizonDeg).sets[0] ?? null;
  // An open end falls back to the window edge, which keeps f finite.
  const from = rose ?? windowStart;
  const to = sets ?? windowEnd;
  return { up: true, rose, sets, f: clamp((timeMs - from) / Math.max(1, to - from), 0, 1) };
}

/** The sun's current arc. Looks 24 h either way, or 28.8 h ahead when down. */
export function sunArc(timeMs: number, lat = 0, lon = 0): BodyArc {
  return arcAt((t) => sunAt(t, lat, lon).alt, SUN_HORIZON_DEG, timeMs);
}

/** The moon's current arc. Looks 24 h either way, or 28.8 h ahead when down. */
export function moonArc(timeMs: number, lat = 0, lon = 0): BodyArc {
  return arcAt((t) => moonAt(t, lat, lon).alt, MOON_HORIZON_DEG, timeMs);
}

/* Local time */

interface Zone {
  tz: string;
  clock: Intl.DateTimeFormat;
}

interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function makeZone(tz: string): Zone {
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    calendar: 'gregory',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    era: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  return { tz: clock.resolvedOptions().timeZone, clock };
}

const UTC_ZONE: Zone = makeZone('UTC');
/** Formatters are costly to build, so each valid zone is built once. */
const zoneCache = new Map<string, Zone>([['utc', UTC_ZONE]]);

/** The requested zone, or UTC when the runtime does not recognize it. */
function zoneOf(tz: string): Zone {
  if (typeof tz !== 'string') return UTC_ZONE;
  const key = tz.toLowerCase();
  const cached = zoneCache.get(key);
  if (cached !== undefined) return cached;
  try {
    const zone = makeZone(tz);
    zoneCache.set(key, zone);
    zoneCache.set(zone.tz.toLowerCase(), zone);
    return zone;
  } catch {
    return UTC_ZONE;
  }
}

function wallTimeAt(timeMs: number, zone: Zone): WallTime {
  const wall: WallTime = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
  let beforeCommonEra = false;
  for (const { type, value } of zone.clock.formatToParts(Math.floor(timeMs))) {
    switch (type) {
      case 'era':
        beforeCommonEra = value.startsWith('B');
        break;
      case 'year':
      case 'month':
      case 'day':
      case 'hour':
      case 'minute':
      case 'second':
        wall[type] = Number(value);
        break;
      default:
        break;
    }
  }
  if (beforeCommonEra) wall.year = 1 - wall.year;
  // Some runtimes print midnight as hour 24.
  wall.hour %= 24;
  return wall;
}

/** Midnight of a civil date read as UTC. Days past the month end roll over. */
function civilDateAsUtc(year: number, month: number, day: number): number {
  // Unlike Date.UTC, this does not remap years 0-99 to 1900-1999.
  return new Date(0).setUTCFullYear(year, month - 1, day);
}

/** Local wall clock minus UTC at an instant, in milliseconds. */
function offsetAt(timeMs: number, zone: Zone): number {
  const wholeSecond = Math.floor(timeMs / SECOND_MS) * SECOND_MS;
  const wall = wallTimeAt(wholeSecond, zone);
  const secondOfDay = wall.hour * 3600 + wall.minute * 60 + wall.second;
  return civilDateAsUtc(wall.year, wall.month, wall.day) + secondOfDay * SECOND_MS - wholeSecond;
}

/** Resolve the first occurrence of a wall time, or the end of a clock gap. */
function resolveWallTime(wallMs: number, zone: Zone): number {
  const offsetBefore = offsetAt(wallMs - DAY_MS, zone);
  const offsetAfter = offsetAt(wallMs + DAY_MS, zone);
  const early = wallMs - Math.max(offsetBefore, offsetAfter);
  const late = wallMs - Math.min(offsetBefore, offsetAfter);
  if (early + offsetAt(early, zone) === wallMs) return early;
  if (late + offsetAt(late, zone) === wallMs) return late;

  // The clock jumps over the requested time between early and late.
  let lo = early;
  let hi = late;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (mid + offsetAt(mid, zone) >= wallMs) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * The local calendar day containing an instant. The span is 23 h or 25 h on
 * days when the clocks change. An invalid zone falls back to 'UTC'.
 */
export function localDayBounds(nowMs: number, tz = 'UTC'): LocalDayBounds {
  const zone = zoneOf(tz);
  const { year, month, day } = wallTimeAt(nowMs, zone);
  const midnight = civilDateAsUtc(year, month, day);
  return {
    year,
    month,
    day,
    startMs: resolveWallTime(midnight, zone),
    endMs: resolveWallTime(midnight + DAY_MS, zone),
    tz: zone.tz,
  };
}

/** "HH:MM" on the 24-hour clock in `tz`; midnight is "00:00". */
export function formatLocalHm(timeMs: number, tz = 'UTC'): string {
  const { hour, minute } = wallTimeAt(timeMs, zoneOf(tz));
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** Fractional wall-clock hour in `tz`, in [0, 24). */
export function localHourOf(timeMs: number, tz = 'UTC'): number {
  const wholeMs = Math.floor(timeMs);
  const { hour, minute, second } = wallTimeAt(wholeMs, zoneOf(tz));
  const millis = wholeMs - Math.floor(wholeMs / SECOND_MS) * SECOND_MS;
  return ((hour * 3600 + minute * 60 + second) * SECOND_MS + millis) / (3600 * SECOND_MS);
}

/* Snapshot */

function normalizeLat(lat: number): number {
  return Number.isFinite(lat) ? clamp(lat, -90, 90) : 0;
}

function normalizeLon(lon: number): number {
  if (!Number.isFinite(lon)) return 0;
  if (lon >= -180 && lon <= 180) return lon;
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function normalizeNow(nowMs: number): number {
  return Number.isFinite(nowMs) && Math.abs(nowMs) <= MAX_NOW_MS ? nowMs : Date.now();
}

/** Sample just inside both ends of each dark, moon-up interval. Even a brief
 * overlap counts, and illumination can pass 2% during the interval. */
function moonShowsBetween(fromMs: number, toMs: number, sun: Crossings, moon: Crossings): boolean {
  const samples = [
    fromMs, toMs - 1,
    ...sun.sets.map((t) => t + 1),
    ...moon.rises.map((t) => t + 1),
    ...sun.rises.map((t) => t - 1),
    ...moon.sets.map((t) => t - 1),
  ];
  return samples.some((t) =>
    t >= fromMs && t < toMs &&
    sun.altitudeAt(t) < SUN_HORIZON_DEG &&
    moon.altitudeAt(t) > MOON_HORIZON_DEG &&
    moonPhase(t).lit >= MIN_VISIBLE_LIT
  );
}

/**
 * Everything about the sun and moon for one place and the local calendar day
 * containing `nowMs`. Latitude is clamped, longitude is wrapped, and an unknown
 * zone or an unusable number falls back to its default.
 */
export function computeAstronomy(
  lat: number = 0,
  lon: number = 0,
  tz: string = 'UTC',
  nowMs: number = Date.now(),
): AstronomySnapshot {
  const safeLat = normalizeLat(lat);
  const safeLon = normalizeLon(lon);
  const safeNow = normalizeNow(nowMs);
  const day = localDayBounds(safeNow, tz);
  const hmOrNull = (timeMs: number | null): string | null =>
    timeMs === null ? null : formatLocalHm(timeMs, day.tz);

  const sunTrack = trackAltitude((t) => sunAt(t, safeLat, safeLon).alt, day.startMs, day.endMs);
  const noon = sunTrack.points.reduce((best, p) => (p.alt > best.alt ? p : best));

  // A day can hold two rises or two sets about 24 h apart. The first rise and
  // the last set are the ones on either side of that day's solar noon.
  const horizon = crossingsOf(sunTrack, SUN_HORIZON_DEG);
  const sunriseMs = horizon.rises[0] ?? null;
  const sunsetMs = horizon.sets.at(-1) ?? null;
  const twilight = crossingsOf(sunTrack, CIVIL_TWILIGHT_DEG);
  const civilDawnMs = twilight.rises[0] ?? null;
  const civilDuskMs = twilight.sets.at(-1) ?? null;

  let polarState: PolarState = 'normal';
  if (sunriseMs === null && sunsetMs === null) {
    polarState = noon.alt > SUN_HORIZON_DEG ? 'polar_day' : 'polar_night';
  }

  // Prefer the climb into solar noon and the descent out of it. The fallbacks
  // apply when the zone puts solar noon near local midnight.
  const golden = bandPasses(sunTrack, SUN_HORIZON_DEG, GOLDEN_HOUR_TOP_DEG);
  const goldenHourMorning =
    golden.rising.findLast((span) => span.startMs < noon.t) ?? golden.rising[0] ?? null;
  const goldenHourEvening =
    golden.falling.find((span) => span.endMs > noon.t) ?? golden.falling.at(-1) ?? null;

  const moonTrack = trackAltitude((t) => moonAt(t, safeLat, safeLon).alt, day.startMs, day.endMs);
  const lunar = crossingsOf(moonTrack, MOON_HORIZON_DEG);
  const moonriseMs = lunar.rises[0] ?? null;
  const moonsetMs = lunar.sets.at(-1) ?? null;

  // Solar altitude can peak at midnight near a pole. Anchor tonight to
  // local 12:00 instead, and include the whole local day in polar night.
  const isPolarNight = polarState === 'polar_night';
  const nightFrom = isPolarNight
    ? day.startMs
    : resolveWallTime(civilDateAsUtc(day.year, day.month, day.day) + DAY_MS / 2, zoneOf(day.tz));
  let moonVisibleTonight = moonShowsBetween(nightFrom, day.endMs, horizon, lunar);
  if (!isPolarNight && !moonVisibleTonight) {
    const nightTo = day.startMs + 1.5 * DAY_MS;
    const morningSun = trackAltitude(sunTrack.altitudeAt, day.endMs, nightTo);
    const morningMoon = trackAltitude(moonTrack.altitudeAt, day.endMs, nightTo);
    moonVisibleTonight = moonShowsBetween(
      day.endMs, nightTo,
      crossingsOf(morningSun, SUN_HORIZON_DEG),
      crossingsOf(morningMoon, MOON_HORIZON_DEG),
    );
  }

  const sun = sunAt(safeNow, safeLat, safeLon);
  const moon = moonAt(safeNow, safeLat, safeLon);

  return {
    lat: safeLat,
    lon: safeLon,
    tz: day.tz,
    nowMs: safeNow,
    localDate: [day.year, day.month, day.day],
    localHour: localHourOf(safeNow, day.tz),

    sun,
    moon: {
      ...moon,
      ...moonPhase(safeNow),
      lean: moonLean(safeNow, safeLat, safeLon),
      up: moon.alt > MOON_HORIZON_DEG,
    },
    sunUp: sun.alt > SUN_HORIZON_DEG,

    sunriseMs,
    sunsetMs,
    sunriseHm: hmOrNull(sunriseMs),
    sunsetHm: hmOrNull(sunsetMs),

    civilDawnMs,
    civilDuskMs,
    civilDawnHm: hmOrNull(civilDawnMs),
    civilDuskHm: hmOrNull(civilDuskMs),

    goldenHourMorning,
    goldenHourEvening,

    solarNoonMs: noon.t,
    solarNoonAlt: noon.alt,

    polarState,
    daylightMinutes: timeAbove(sunTrack, SUN_HORIZON_DEG) / MINUTE_MS,

    moonriseMs,
    moonsetMs,
    moonriseHm: hmOrNull(moonriseMs),
    moonsetHm: hmOrNull(moonsetMs),
    moonVisibleTonight,
  };
}
