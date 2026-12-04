import {
  Injectable,
  BadGatewayException,
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Coordinate, NavigationRoute } from '../domain/protocol.js';
import { RuntimeStreams } from './runtime-streams.js';
import {
  GUIDE_BEARING_TOLERANCE,
  guidedPoints,
} from '../domain/route-guidance.js';

interface DirectionsResponse {
  code: string;
  routes?: Array<{
    geometry: NavigationRoute['geometry'];
    distance: number;
    duration: number;
    legs: Array<{ distance: number; duration: number; steps: unknown[] }>;
  }>;
}

@Injectable()
export class MapboxRouting {
  constructor(
    private readonly config: ConfigService,
    private readonly streams: RuntimeStreams,
  ) {}
  async calculate(
    origin: Coordinate | undefined,
    stops: Array<Coordinate & { stopId: string }>,
    /** Route the driver chose at publication; guide points keep the provider on it. */
    guide: Coordinate[] = [],
  ): Promise<NavigationRoute> {
    const points = guidedPoints(origin, stops, guide);
    if (points.length < 2)
      throw new BadRequestException('Se requieren dos puntos para calcular');
    const token = this.config.getOrThrow<string>('MAPBOX_ACCESS_TOKEN');
    const redis = await this.streams.redis();
    if (await redis.exists('krow:mapbox:circuit'))
      throw new ServiceUnavailableException(
        'Enrutamiento temporalmente no disponible',
      );
    const route: NavigationRoute = {
      provider: 'mapbox',
      calculatedAt: new Date().toISOString(),
      geometry: { type: 'LineString', coordinates: [] },
      distanceMeters: 0,
      durationSeconds: 0,
      stopIds: stops.map((s) => s.stopId),
      legs: [],
      trafficAvailable: false,
    };
    // Provider legs end at stops, guide points and request boundaries; KROW keeps
    // one leg per stop by merging the legs that end anywhere else.
    let pending = {
      distanceMeters: 0,
      durationSeconds: 0,
      steps: [] as unknown[],
    };
    // Split preserving order and a shared boundary between requests.
    for (let offset = 0; offset < points.length - 1; offset += 24) {
      const quotaKey = `krow:mapbox:quota:${Math.floor(Date.now() / 60000)}`;
      const count = await redis.incr(quotaKey);
      if (count === 1) await redis.expire(quotaKey, 120);
      if (count > Number(this.config.get('MAPBOX_REQUESTS_PER_MINUTE', 250)))
        throw new ServiceUnavailableException(
          'Capacidad de rutas temporalmente agotada',
        );
      const chunk = points.slice(offset, offset + 25);
      const coordinates = chunk.map((p) => `${p.lng},${p.lat}`).join(';');
      // Guide points are silent: they shape the path without ending a leg.
      const waypoints = chunk
        .map((p, index) => ({ p, index }))
        .filter(
          ({ p, index }) =>
            index === 0 || index === chunk.length - 1 || p.stopId !== undefined,
        )
        .map(({ index }) => index);
      const guided = waypoints.length < chunk.length;
      const url = new URL(
        `https://api.mapbox.com/directions/v5/mapbox/driving-traffic/${coordinates}`,
      );
      url.search = new URLSearchParams({
        access_token: token,
        geometries: 'geojson',
        overview: 'full',
        steps: 'true',
        language: 'es',
        annotations: 'distance,duration,congestion_numeric,maxspeed',
        alternatives: 'false',
        ...(guided
          ? {
              waypoints: waypoints.join(';'),
              bearings: chunk
                .map((p, index) =>
                  p.bearing !== undefined && !waypoints.includes(index)
                    ? `${p.bearing},${GUIDE_BEARING_TOLERANCE}`
                    : '',
                )
                .join(';'),
            }
          : {}),
      }).toString();
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error('provider_unavailable');
        const body = (await response.json()) as DirectionsResponse;
        const result = body.routes?.[0];
        if (
          body.code !== 'Ok' ||
          !result ||
          !Number.isFinite(result.distance) ||
          !Number.isFinite(result.duration) ||
          result.geometry?.type !== 'LineString' ||
          result.geometry.coordinates.length < 2 ||
          result.legs?.length !== waypoints.length - 1
        )
          throw new Error('invalid_route');
        if (
          result.geometry.coordinates.some(
            (p) =>
              p.length < 2 ||
              !Number.isFinite(p[0]) ||
              !Number.isFinite(p[1]) ||
              Math.abs(p[0]) > 180 ||
              Math.abs(p[1]) > 90,
          )
        )
          throw new Error('invalid_geometry');
        route.geometry.coordinates.push(
          ...(offset
            ? result.geometry.coordinates.slice(1)
            : result.geometry.coordinates),
        );
        route.distanceMeters += result.distance;
        route.durationSeconds += result.duration;
        result.legs.forEach((leg, index) => {
          pending = {
            distanceMeters: pending.distanceMeters + leg.distance,
            durationSeconds: pending.durationSeconds + leg.duration,
            steps: [...pending.steps, ...leg.steps],
          };
          const end = chunk[waypoints[index + 1]];
          const last = offset + waypoints[index + 1] === points.length - 1;
          if (end.stopId !== undefined || last) {
            route.legs.push(pending);
            pending = { distanceMeters: 0, durationSeconds: 0, steps: [] };
          }
        });
      } catch {
        const failures = await redis.incr('krow:mapbox:failures');
        await redis.expire('krow:mapbox:failures', 60);
        if (failures >= 3)
          await redis.set('krow:mapbox:circuit', 'open', { EX: 30 });
        throw new BadGatewayException(
          'No se pudo actualizar la ruta; conserva la última disponible',
        );
      }
    }
    let distance = 0,
      duration = 0;
    route.stopProgress = stops.map((stop, index) => {
      const legIndex = origin ? index : index - 1;
      if (legIndex >= 0) {
        distance += route.legs[legIndex].distanceMeters;
        duration += route.legs[legIndex].durationSeconds;
      }
      return {
        stopId: stop.stopId,
        distanceMeters: distance,
        durationSeconds: duration,
      };
    });
    // driving-traffic can fall back to historical/free-flow data. Never assert live
    // coverage merely because the request used this profile.
    return route;
  }
}
