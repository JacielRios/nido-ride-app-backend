import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

type Point = { lat: number; lng: number };

/**
 * A Google alternative the driver may publish. The server signs it when it is
 * offered, so publication stores exactly the geometry the driver saw without
 * asking Google again, and a client cannot submit a geometry of its own.
 */
export interface RouteOption {
  destination: Point;
  encodedPolyline: string;
  distanceMeters: number;
  durationSeconds: number;
  bounds: { northeast: Point; southwest: Point };
  summary: string;
  calculatedAt: string;
}

/** Long enough to resume a recurring publication the same day. */
export const ROUTE_OPTION_TTL_MS = 24 * 60 * 60 * 1000;
const VERSION = 1;

const key = (secret: string) =>
  createHash('sha256').update(`krow:route-option:${secret}`).digest();

const mac = (secret: string, body: string) =>
  createHmac('sha256', key(secret)).update(body).digest('base64url');

export function signRouteOption(
  secret: string,
  option: RouteOption,
  now = Date.now(),
): string {
  const body = Buffer.from(
    JSON.stringify({ v: VERSION, exp: now + ROUTE_OPTION_TTL_MS, option }),
  ).toString('base64url');
  return `${body}.${mac(secret, body)}`;
}

export class InvalidRouteOptionError extends Error {}

export function verifyRouteOption(
  secret: string,
  token: string,
  now = Date.now(),
): RouteOption {
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined)
    throw new InvalidRouteOptionError('La ruta seleccionada no es válida');
  const expected = Buffer.from(mac(secret, body));
  const received = Buffer.from(signature);
  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received)
  )
    throw new InvalidRouteOptionError('La ruta seleccionada no es válida');
  let parsed: { v?: unknown; exp?: unknown; option?: RouteOption };
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      v?: unknown;
      exp?: unknown;
      option?: RouteOption;
    };
  } catch {
    throw new InvalidRouteOptionError('La ruta seleccionada no es válida');
  }
  if (parsed.v !== VERSION || !parsed.option)
    throw new InvalidRouteOptionError('La ruta seleccionada no es válida');
  if (typeof parsed.exp !== 'number' || parsed.exp < now)
    throw new InvalidRouteOptionError(
      'La ruta seleccionada expiró. Vuelve a elegir tu ruta en el mapa.',
    );
  return parsed.option;
}

/** Same point up to ~10 cm: the option belongs to the trip's destination. */
export const sameDestination = (a: Point, b: Point) =>
  Math.abs(a.lat - b.lat) < 1e-6 && Math.abs(a.lng - b.lng) < 1e-6;

/** Stable identity of a geometry for idempotent publication retries. */
export const routeFingerprint = (encodedPolyline: string) =>
  createHash('sha256').update(encodedPolyline).digest('hex');

/**
 * Identity of a submitted option for idempotent retries. It reads the geometry
 * without checking the signature or expiry: a retry of an already committed
 * publication must still match after the option expires, and publication
 * itself always verifies the token.
 */
export function routeOptionIdentity(token: string): string {
  try {
    const parsed = JSON.parse(
      Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8'),
    ) as { option?: { encodedPolyline?: unknown } };
    if (typeof parsed.option?.encodedPolyline === 'string')
      return routeFingerprint(parsed.option.encodedPolyline);
  } catch {
    // Fall through: an unreadable token is identified by its own text.
  }
  return createHash('sha256').update(token).digest('hex');
}
