import {
  ROUTE_OPTION_TTL_MS,
  routeOptionIdentity,
  sameDestination,
  signRouteOption,
  verifyRouteOption,
} from './route-option.js';

describe('signed route options', () => {
  const option = {
    destination: { lat: 25.68, lng: -100.2 },
    encodedPolyline: '_p~iF~ps|U_ulLnnqC',
    distanceMeters: 9000,
    durationSeconds: 900,
    bounds: {
      northeast: { lat: 25.7, lng: -100.1 },
      southwest: { lat: 25.6, lng: -100.3 },
    },
    summary: 'Av. Pablo Livas',
    calculatedAt: '2026-12-04T12:00:00.000Z',
  };

  it('round-trips an option signed by the same secret', () => {
    const token = signRouteOption('secret', option, 1000);
    expect(verifyRouteOption('secret', token, 2000)).toEqual(option);
  });

  it('rejects another secret, an edited body and an expired option', () => {
    const token = signRouteOption('secret', option, 1000);
    expect(() => verifyRouteOption('other', token, 2000)).toThrow(
      'no es válida',
    );
    const [, signature] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({
        v: 1,
        exp: 10_000_000,
        option: { ...option, encodedPolyline: 'abc' },
      }),
    ).toString('base64url');
    expect(() =>
      verifyRouteOption('secret', `${forged}.${signature}`, 2000),
    ).toThrow('no es válida');
    expect(() =>
      verifyRouteOption('secret', token, 1000 + ROUTE_OPTION_TTL_MS + 1),
    ).toThrow('expiró');
  });

  it('identifies retries by geometry, not by signing time', () => {
    expect(routeOptionIdentity(signRouteOption('secret', option, 1))).toBe(
      routeOptionIdentity(signRouteOption('secret', option, 99)),
    );
    expect(routeOptionIdentity('not-a-token')).toHaveLength(64);
  });

  it('compares destinations with a small tolerance', () => {
    expect(
      sameDestination(
        { lat: 25.68, lng: -100.2 },
        { lat: 25.6800001, lng: -100.2 },
      ),
    ).toBe(true);
    expect(
      sameDestination(
        { lat: 25.68, lng: -100.2 },
        { lat: 25.681, lng: -100.2 },
      ),
    ).toBe(false);
  });
});
