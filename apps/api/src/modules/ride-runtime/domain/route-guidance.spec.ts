import { distanceMeters } from '../../routes/domain/corridor-geometry.js';
import { committedGuide, guidedPoints } from './route-guidance.js';

describe('committed route guidance', () => {
  // A straight east-west road of ~10 km.
  const guide = Array.from({ length: 11 }, (_, index) => ({
    lat: 25.66,
    lng: -100.25 + index * 0.00995,
  }));
  const stop = (id: string, lng: number) => ({ stopId: id, lat: 25.66, lng });

  it('adds silent points of the chosen road between the vehicle and each stop', () => {
    const origin = { lat: 25.66, lng: -100.25 };
    const points = guidedPoints(
      origin,
      [stop('a', -100.2), stop('b', -100.151)],
      guide,
    );
    expect(points[0]).toBe(origin);
    expect(points.filter((p) => p.stopId).map((p) => p.stopId)).toEqual([
      'a',
      'b',
    ]);
    const guides = points.filter((p) => p.bearing !== undefined);
    expect(guides.length).toBeGreaterThan(4);
    // Heading east along the road.
    expect(guides.every((p) => p.bearing === 90)).toBe(true);
    // Points stay in travel order.
    const along = points.map((p) => distanceMeters(origin, p));
    expect([...along].sort((x, y) => x - y)).toEqual(along);
  });

  it('fits within one provider request and never guides backwards', () => {
    const stops = Array.from({ length: 5 }, (_, i) =>
      stop(`s${i}`, -100.24 + i * 0.02),
    );
    expect(
      guidedPoints({ lat: 25.66, lng: -100.25 }, stops, guide).length,
    ).toBeLessThanOrEqual(25);
    // A vehicle already past the first stop gets no guide towards it.
    const past = guidedPoints(
      { lat: 25.66, lng: -100.17 },
      [stop('behind', -100.2)],
      guide,
    );
    expect(past).toHaveLength(2);
  });

  it('falls back to the bare stops without a usable committed route', () => {
    const points = [stop('a', -100.2), stop('b', -100.18)];
    expect(guidedPoints(undefined, points, [])).toEqual(points);
    expect(committedGuide(null)).toEqual([]);
    expect(committedGuide('invalid~')).toEqual([]);
    expect(committedGuide('_p~iF~ps|U_ulLnnqC')).toHaveLength(2);
  });
});
