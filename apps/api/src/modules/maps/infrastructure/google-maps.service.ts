/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- Google REST payloads are validated by status and mapped at this boundary. */
import {
  BadGatewayException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

type Params = Record<string, string | number | undefined>;
export interface GoogleRoutePreview {
  encodedPolyline: string;
  distanceMeters: number;
  durationSeconds: number;
  bounds: {
    northeast: { lat: number; lng: number };
    southwest: { lat: number; lng: number };
  };
  provider: 'google';
  calculatedAt: string;
}
export interface GoogleRouteAlternative extends GoogleRoutePreview {
  /** Google's short road description, e.g. "Av. Eloy Cavazos". */
  summary: string;
}

/** Google returns at most three driving alternatives; KROW never shows more. */
export const MAX_ROUTE_ALTERNATIVES = 3;
/** Alternatives omit traffic, so identical requests can be reused for longer. */
const ALTERNATIVES_CACHE_MS = 10 * 60_000;

@Injectable()
export class GoogleMapsService {
  private readonly apiKey?: string;
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly requestsPerMinute: number;
  private budget = { startedAt: Date.now(), count: 0 };
  private readonly cache = new Map<
    string,
    { expiresAt: number; value: unknown }
  >();

  constructor(config: ConfigService) {
    this.apiKey = config.get<string>('GOOGLE_MAPS_API_KEY');
    this.requestsPerMinute = Number(
      config.get<string>('GOOGLE_MAPS_REQUESTS_PER_MINUTE', '250'),
    );
  }

  async autocomplete(query: string, sessionToken?: string) {
    const json = await this.get(
      'https://maps.googleapis.com/maps/api/place/autocomplete/json',
      {
        input: query,
        sessiontoken: sessionToken,
        language: 'es',
        components: 'country:mx',
      },
    );
    if (json.status === 'ZERO_RESULTS') return [];
    this.assertOk(json);
    return (json.predictions ?? []).map((item: any) => ({
      placeId: item.place_id,
      description: item.description,
      mainText: item.structured_formatting?.main_text ?? item.description,
      secondaryText: item.structured_formatting?.secondary_text ?? '',
    }));
  }

  async placeDetails(placeId: string, sessionToken?: string) {
    const json = await this.get(
      'https://maps.googleapis.com/maps/api/place/details/json',
      {
        place_id: placeId,
        sessiontoken: sessionToken,
        fields: 'place_id,formatted_address,geometry/location',
        language: 'es',
      },
    );
    this.assertOk(json);
    return {
      placeId: json.result.place_id,
      formattedAddress: json.result.formatted_address,
      location: json.result.geometry.location,
    };
  }

  async reverseGeocode(point: { lat: number; lng: number }) {
    const json = await this.get(
      'https://maps.googleapis.com/maps/api/geocode/json',
      {
        latlng: `${point.lat},${point.lng}`,
        language: 'es',
      },
    );
    if (json.status === 'ZERO_RESULTS') return null;
    this.assertOk(json);
    const result = json.results[0];
    const components = (result.address_components ?? []) as Array<{
      long_name: string;
      types: string[];
    }>;
    const component = (type: string) =>
      components.find((item) => item.types.includes(type))?.long_name ?? null;
    return {
      formattedAddress: result.formatted_address as string,
      placeId: (result.place_id as string | undefined) ?? null,
      municipality: component('administrative_area_level_2'),
      road: component('route'),
      streetNumber: component('street_number'),
      neighborhood:
        component('neighborhood') ?? component('sublocality_level_1'),
    };
  }

  async routePreview(
    origin: { lat: number; lng: number },
    destination: { lat: number; lng: number },
    departureTime?: string,
    waypoints: Array<{ lat: number; lng: number }> = [],
  ): Promise<GoogleRoutePreview | null> {
    const json = await this.get(
      'https://maps.googleapis.com/maps/api/directions/json',
      {
        origin: `${origin.lat},${origin.lng}`,
        destination: `${destination.lat},${destination.lng}`,
        mode: 'driving',
        language: 'es',
        waypoints: waypoints.length
          ? waypoints.map((p) => `${p.lat},${p.lng}`).join('|')
          : undefined,
        departure_time: departureTime
          ? Math.floor(new Date(departureTime).getTime() / 1000)
          : undefined,
      },
    );
    if (json.status === 'ZERO_RESULTS') return null;
    this.assertOk(json);
    const route = json.routes[0];
    return {
      encodedPolyline: route.overview_polyline.points,
      distanceMeters: (route.legs ?? []).reduce(
        (sum: number, leg: any) => sum + (leg.distance?.value ?? 0),
        0,
      ),
      durationSeconds: (route.legs ?? []).reduce(
        (sum: number, leg: any) => sum + (leg.duration?.value ?? 0),
        0,
      ),
      bounds: route.bounds,
      provider: 'google',
      calculatedAt: new Date().toISOString(),
    };
  }

  /**
   * Up to three drivable routes, without waypoints or departure time: the
   * cheapest Directions request and the only one for which Google returns
   * alternatives. The chosen geometry is persisted as-is, never recomputed.
   */
  async routeAlternatives(
    origin: { lat: number; lng: number },
    destination: { lat: number; lng: number },
  ): Promise<GoogleRouteAlternative[]> {
    const json = await this.get(
      'https://maps.googleapis.com/maps/api/directions/json',
      {
        origin: `${origin.lat},${origin.lng}`,
        destination: `${destination.lat},${destination.lng}`,
        mode: 'driving',
        language: 'es',
        alternatives: 'true',
      },
      ALTERNATIVES_CACHE_MS,
    );
    if (json.status === 'ZERO_RESULTS') return [];
    this.assertOk(json);
    const calculatedAt = new Date().toISOString();
    const seen = new Set<string>();
    const routes: GoogleRouteAlternative[] = [];
    for (const route of (json.routes ?? []) as any[]) {
      const encodedPolyline = route?.overview_polyline?.points;
      if (typeof encodedPolyline !== 'string' || seen.has(encodedPolyline))
        continue;
      seen.add(encodedPolyline);
      routes.push({
        encodedPolyline,
        distanceMeters: (route.legs ?? []).reduce(
          (sum: number, leg: any) => sum + (leg.distance?.value ?? 0),
          0,
        ),
        durationSeconds: (route.legs ?? []).reduce(
          (sum: number, leg: any) => sum + (leg.duration?.value ?? 0),
          0,
        ),
        bounds: route.bounds,
        summary: typeof route.summary === 'string' ? route.summary : '',
        provider: 'google',
        calculatedAt,
      });
      if (routes.length === MAX_ROUTE_ALTERNATIVES) break;
    }
    return routes;
  }

  private async get(
    base: string,
    params: Params,
    cacheMs = 60_000,
  ): Promise<any> {
    if (!this.apiKey)
      throw new ServiceUnavailableException(
        'Google Maps no está configurado en el backend',
      );
    const search = new URLSearchParams({ key: this.apiKey });
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined) search.set(key, String(value));
    });
    const url = `${base}?${search.toString()}`;
    const cached = this.cache.get(url);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const pending = this.inflight.get(url);
    if (pending) return pending;
    const request = this.fetchAndCache(url, cacheMs).finally(() =>
      this.inflight.delete(url),
    );
    this.inflight.set(url, request);
    return request;
  }
  private async fetchAndCache(url: string, cacheMs: number): Promise<unknown> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (Date.now() - this.budget.startedAt >= 60000)
        this.budget = { startedAt: Date.now(), count: 0 };
      if (this.budget.count >= this.requestsPerMinute)
        throw new ServiceUnavailableException(
          'Mapas temporalmente ocupados. Intenta nuevamente.',
        );
      this.budget.count++;
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const value = await response.json();
        if (this.cache.size >= 256)
          this.cache.delete(String(this.cache.keys().next().value));
        this.cache.set(url, { value, expiresAt: Date.now() + cacheMs });
        return value;
      } catch (error) {
        lastError = error;
      }
    }
    throw new BadGatewayException(
      lastError instanceof Error
        ? lastError.message
        : 'Google Maps no respondió',
    );
  }

  private assertOk(json: any) {
    if (json.status !== 'OK')
      throw new BadGatewayException(
        json.error_message ?? `Google Maps: ${json.status}`,
      );
  }
}
