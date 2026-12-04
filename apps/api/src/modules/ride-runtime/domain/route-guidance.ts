import {
  distanceMeters,
  projectToPath,
} from '../../routes/domain/corridor-geometry.js';
import { decodeGooglePolyline } from '../../routes/domain/polyline.js';
import type { Coordinate } from './protocol.js';

/** Mapbox Directions accepts at most 25 coordinates per request. */
export const MAPBOX_MAX_COORDINATES = 25;
/** Guide points closer than this would only add noise to the request. */
const MIN_GUIDE_SPACING_METERS = 800;
/** Accepted heading deviation at a guide point, so it snaps to the right carriageway. */
export const GUIDE_BEARING_TOLERANCE = 45;

export type GuidedPoint = Coordinate & {
  /** Set on stops: the provider must end a leg there. */
  stopId?: string;
  /** Set on silent guide points: heading of the chosen route, in degrees. */
  bearing?: number;
};

/** The route the driver chose at publication, as a list of points. */
export function committedGuide(polyline: string | null | undefined) {
  if (!polyline) return [];
  try {
    return decodeGooglePolyline(polyline).coordinates.map(([lng, lat]) => ({
      lat,
      lng,
    }));
  } catch {
    return [];
  }
}

function pointAt(path: Coordinate[], target: number) {
  let traveled = 0;
  for (let index = 1; index < path.length; index++) {
    const a = path[index - 1],
      b = path[index];
    const segment = distanceMeters(a, b);
    if (segment > 0 && traveled + segment >= target) {
      const t = (target - traveled) / segment;
      return {
        lat: a.lat + t * (b.lat - a.lat),
        lng: a.lng + t * (b.lng - a.lng),
        bearing: bearing(a, b),
      };
    }
    traveled += segment;
  }
  return null;
}

function bearing(a: Coordinate, b: Coordinate) {
  const rad = Math.PI / 180;
  const y = Math.sin((b.lng - a.lng) * rad) * Math.cos(b.lat * rad);
  const x =
    Math.cos(a.lat * rad) * Math.sin(b.lat * rad) -
    Math.sin(a.lat * rad) *
      Math.cos(b.lat * rad) *
      Math.cos((b.lng - a.lng) * rad);
  return Math.round((((Math.atan2(y, x) / rad) % 360) + 360) % 360);
}

/**
 * Inserts silent points of the committed route between the vehicle and each
 * remaining stop, so the provider follows the road the driver chose instead of
 * its own fastest path. The result stays within one provider request whenever
 * the stops themselves fit in one.
 */
export function guidedPoints(
  origin: Coordinate | undefined,
  stops: Array<Coordinate & { stopId: string }>,
  guide: Coordinate[],
  maxCoordinates = MAPBOX_MAX_COORDINATES,
): GuidedPoint[] {
  const anchors: GuidedPoint[] = origin ? [origin, ...stops] : [...stops];
  const budget = maxCoordinates - anchors.length;
  if (guide.length < 2 || budget <= 0 || anchors.length < 2) return anchors;
  const progress = anchors.map((point) => projectToPath(point, guide).progress);
  // Only forward gaps along the chosen route are guided; never send the vehicle back.
  const gaps = progress
    .slice(1)
    .map((end, index) => Math.max(0, end - progress[index]));
  const guided = gaps.reduce((sum, gap) => sum + gap, 0);
  if (guided === 0) return anchors;
  const spacing = Math.max(MIN_GUIDE_SPACING_METERS, guided / budget);
  const result: GuidedPoint[] = [anchors[0]];
  gaps.forEach((gap, index) => {
    const count = Math.max(0, Math.ceil(gap / spacing) - 1);
    for (let step = 1; step <= count; step++) {
      const point = pointAt(
        guide,
        progress[index] + (gap * step) / (count + 1),
      );
      if (point) result.push(point);
    }
    result.push(anchors[index + 1]);
  });
  return result;
}
