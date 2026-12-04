import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { MapboxRouting } from './mapbox-routing.js';
import type { RuntimeStreams } from './runtime-streams.js';

describe('MapboxRouting with the committed route', () => {
  afterEach(() => jest.restoreAllMocks());

  const redis = {
    exists: jest.fn(() => Promise.resolve(0)),
    incr: jest.fn(() => Promise.resolve(1)),
    expire: jest.fn(() => Promise.resolve(true)),
    set: jest.fn(() => Promise.resolve('OK')),
  };
  const routing = () =>
    new MapboxRouting(
      new ConfigService({ MAPBOX_ACCESS_TOKEN: 'pk.synthetic' }),
      { redis: () => Promise.resolve(redis) } as unknown as RuntimeStreams,
    );

  it('marks guide points as silent and keeps one leg per stop', async () => {
    const fetch = jest.spyOn(global, 'fetch').mockImplementation((input) => {
      const url = new URL((input as URL).toString());
      const legs = url.searchParams.get('waypoints')!.split(';').length - 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                geometry: {
                  type: 'LineString',
                  coordinates: [
                    [-100.25, 25.66],
                    [-100.15, 25.66],
                  ],
                },
                distance: legs * 1000,
                duration: legs * 100,
                legs: Array.from({ length: legs }, () => ({
                  distance: 1000,
                  duration: 100,
                  steps: [],
                })),
              },
            ],
          }),
        ),
      );
    });
    const guide = Array.from({ length: 11 }, (_, index) => ({
      lat: 25.66,
      lng: -100.25 + index * 0.00995,
    }));
    const route = await routing().calculate(
      { lat: 25.66, lng: -100.25 },
      [
        { stopId: 'a', lat: 25.66, lng: -100.2 },
        { stopId: 'b', lat: 25.66, lng: -100.151 },
      ],
      guide,
    );
    const url = new URL((fetch.mock.calls[0][0] as URL).toString());
    const coordinates = url.pathname.split('/').pop()!.split(';');
    const waypoints = url.searchParams.get('waypoints')!.split(';').map(Number);
    expect(coordinates.length).toBeGreaterThan(3);
    expect(waypoints[0]).toBe(0);
    expect(waypoints.at(-1)).toBe(coordinates.length - 1);
    expect(waypoints).toHaveLength(3);
    expect(url.searchParams.get('bearings')).toContain('90,45');
    expect(route.legs).toHaveLength(2);
    expect(route.stopProgress?.map((p) => p.stopId)).toEqual(['a', 'b']);
    expect(route.distanceMeters).toBe(
      route.legs.reduce((sum, leg) => sum + leg.distanceMeters, 0),
    );
  });

  it('keeps the previous request shape without a committed route', async () => {
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 'Ok',
          routes: [
            {
              geometry: {
                type: 'LineString',
                coordinates: [
                  [-100.25, 25.66],
                  [-100.2, 25.66],
                ],
              },
              distance: 1000,
              duration: 100,
              legs: [{ distance: 1000, duration: 100, steps: [] }],
            },
          ],
        }),
      ),
    );
    const route = await routing().calculate({ lat: 25.66, lng: -100.25 }, [
      { stopId: 'a', lat: 25.66, lng: -100.2 },
    ]);
    const url = new URL((fetch.mock.calls[0][0] as URL).toString());
    expect(url.searchParams.has('waypoints')).toBe(false);
    expect(route.legs).toHaveLength(1);
  });
});
