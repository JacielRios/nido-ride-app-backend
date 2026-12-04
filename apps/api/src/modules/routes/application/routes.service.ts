import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseService } from '../../../infrastructure/supabase/supabase.service.js';
import type { Database } from '../../../infrastructure/supabase/database.types.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import { GoogleMapsService } from '../../maps/infrastructure/google-maps.service.js';
import { decodeGooglePolyline } from '../domain/polyline.js';
import { CAMPUS_ORIGIN } from '../domain/campus-origin.js';
import { PilotDatabase } from '../../pilot/pilot.database.js';
import { RIDE_FARE_CENTS } from '../../rides/domain/ride-fare.js';
import { projectToPath } from '../domain/corridor-geometry.js';
import {
  InvalidRouteOptionError,
  type RouteOption,
  sameDestination,
  signRouteOption,
  verifyRouteOption,
} from '../domain/route-option.js';
import type {
  RouteAlternativesRequestDto,
  RoutePreviewRequestDto,
  SaveFavoriteRouteDto,
} from '../presentation/route.dto.js';

/** Maximum distance between a selectable stop and the chosen route. */
export const STOP_CORRIDOR_METERS = 500;
/** Departure references in front of the ITNL; never offered as drop-offs. */
const CAMPUS_STOP_PREFIX = 'krow-initial-stop-';
const CAMPUS_DEPARTURE_STOP = 'krow-initial-stop-2';

/** What a ride or favorite is published with: a signed alternative, or a legacy avenue. */
export interface PublicationRouteRequest {
  routeOption?: string;
  corridorId?: string;
  destination: { lat: number; lng: number };
  departureTime?: string;
  transportStopIds?: string[];
}

type RoutesClient = SupabaseClient<Database>;
type FavoriteRouteRow = Database['public']['Tables']['favorite_routes']['Row'];
type TransportStopRow = Database['public']['Tables']['transport_stops']['Row'];
type FavoriteJoinRow = FavoriteRouteRow & {
  corridor: { name: string } | { name: string }[] | null;
  favorite_route_stops: Array<{
    stop_order: number;
    route_fraction: number;
    transport_stop: TransportStopRow | TransportStopRow[] | null;
  }>;
};

@Injectable()
export class RoutesService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly maps: GoogleMapsService,
    @Optional() private readonly pilot?: PilotDatabase,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * Up to three Google alternatives from the ITNL, each with the active stops
   * within 500 m. Each option is signed so publishing reuses it unchanged.
   */
  async alternatives(
    user: AuthenticatedUser,
    dto: RouteAlternativesRequestDto,
  ) {
    const secret = this.routeOptionSecret();
    const routes = await this.maps.routeAlternatives(
      CAMPUS_ORIGIN,
      dto.destination,
    );
    if (!routes.length)
      throw new BadRequestException(
        'Google Maps no encontró una ruta conducible',
      );
    const options = await Promise.all(
      routes.map(async (route, index) => {
        const routeGeoJson = decodeGooglePolyline(route.encodedPolyline);
        const option: RouteOption = {
          destination: { lat: dto.destination.lat, lng: dto.destination.lng },
          encodedPolyline: route.encodedPolyline,
          distanceMeters: route.distanceMeters,
          durationSeconds: route.durationSeconds,
          bounds: route.bounds,
          summary: route.summary,
          calculatedAt: route.calculatedAt,
        };
        return {
          optionId: `route-${index + 1}`,
          routeOption: signRouteOption(secret, option),
          summary: route.summary,
          encodedPolyline: route.encodedPolyline,
          distanceMeters: route.distanceMeters,
          durationSeconds: route.durationSeconds,
          bounds: route.bounds,
          compatibleStops: await this.dropoffStops(user, routeGeoJson),
        };
      }),
    );
    return { options };
  }

  /**
   * Resolves the geometry and the stop list a ride or favorite is stored with.
   * A signed alternative is never recalculated; the legacy avenue path stays
   * for clients that still send corridorId.
   */
  async publicationRoute(
    user: AuthenticatedUser,
    request: PublicationRouteRequest,
    origin: { lat: number; lng: number } = CAMPUS_ORIGIN,
  ) {
    if (request.routeOption) {
      const option = this.readRouteOption(
        request.routeOption,
        request.destination,
      );
      const selectedStops = await this.alternativeStops(
        user,
        request.transportStopIds,
      );
      return {
        selectedStops,
        computed: {
          preview: {
            encodedPolyline: option.encodedPolyline,
            distanceMeters: option.distanceMeters,
            durationSeconds: option.durationSeconds,
            bounds: option.bounds,
            provider: 'google' as const,
            calculatedAt: option.calculatedAt,
          },
          routeGeoJson: decodeGooglePolyline(option.encodedPolyline),
          corridorId: null,
          corridorName: null,
          summary: option.summary,
        },
      };
    }
    if (!request.corridorId)
      throw new BadRequestException('Selecciona una ruta en el mapa');
    const selectedStops = await this.publicationStops(
      user,
      request.corridorId,
      request.transportStopIds,
    );
    const computed = await this.computeWithCompatibleStops(user, {
      origin,
      destination: request.destination,
      departureTime: request.departureTime,
      corridorId: request.corridorId,
      transportStopIds: request.transportStopIds,
    });
    return { selectedStops, computed };
  }

  private readRouteOption(
    token: string,
    destination: { lat: number; lng: number },
  ) {
    let option: RouteOption;
    try {
      option = verifyRouteOption(this.routeOptionSecret(), token);
    } catch (error) {
      if (error instanceof InvalidRouteOptionError)
        throw new BadRequestException(error.message);
      throw error;
    }
    if (!sameDestination(option.destination, destination))
      throw new BadRequestException(
        'La ruta seleccionada corresponde a otro destino. Vuelve a elegirla.',
      );
    return option;
  }

  /** ITNL departure first; the database checks every stop against the route. */
  private async alternativeStops(
    user: AuthenticatedUser,
    transportStopIds?: string[],
  ) {
    if (
      !transportStopIds?.length ||
      new Set(transportStopIds).size !== transportStopIds.length
    )
      throw new BadRequestException(
        'Selecciona al menos una parada de descenso',
      );
    const campus = await this.campusDepartureStop(user);
    if (transportStopIds.includes(campus))
      throw new BadRequestException(
        'La salida del ITNL no puede ser una parada de descenso',
      );
    return [campus, ...transportStopIds];
  }

  private async dropoffStops(
    user: AuthenticatedUser,
    routeGeoJson: ReturnType<typeof decodeGooglePolyline>,
  ) {
    const { data, error } = await this.client(user).rpc(
      'find_compatible_transport_stops',
      { p_route_geojson: routeGeoJson, p_corridor_m: STOP_CORRIDOR_METERS },
    );
    if (error) throw new BadRequestException(error.message);
    return (data ?? [])
      .filter((stop) => !stop.external_id?.startsWith(CAMPUS_STOP_PREFIX))
      .map((stop) => ({
        stopId: stop.stop_id,
        externalId: stop.external_id,
        name: stop.name,
        address: stop.address,
        municipality: stop.municipality,
        location: { lat: Number(stop.lat), lng: Number(stop.lng) },
        distanceFromRouteMeters: Math.round(Number(stop.distance_from_route_m)),
        routeFraction: Number(stop.route_fraction),
      }));
  }

  private async campusDepartureStop(user: AuthenticatedUser) {
    const { data: campus, error } = await this.client(user)
      .from('transport_stops')
      .select('stop_id')
      .eq('external_id', CAMPUS_DEPARTURE_STOP)
      .eq('active', true)
      .maybeSingle();
    if (error || !campus)
      throw new BadRequestException(
        'La parada de salida del ITNL no está disponible',
      );
    return campus.stop_id;
  }

  private routeOptionSecret() {
    const secret =
      this.config?.get<string>('ROUTE_OPTION_SECRET')?.trim() ||
      this.config?.get<string>('GOOGLE_MAPS_API_KEY')?.trim();
    if (!secret)
      throw new ServiceUnavailableException(
        'Google Maps no está configurado en el backend',
      );
    return secret;
  }

  async preview(user: AuthenticatedUser, dto: RoutePreviewRequestDto) {
    const computed = await this.computeWithCompatibleStops(user, dto);
    return {
      ...computed.preview,
      compatibleStops: computed.compatibleStops,
      corridorId: computed.corridorId ?? null,
      corridorName: computed.corridorName ?? null,
    };
  }

  async computeWithCompatibleStops(
    user: AuthenticatedUser,
    dto: RoutePreviewRequestDto,
  ) {
    if (dto.corridorId) return this.computeCorridor(user, dto);
    const computed = await this.compute(dto);
    const { data, error } = await this.client(user).rpc(
      'find_compatible_transport_stops',
      { p_route_geojson: computed.routeGeoJson, p_corridor_m: 500 },
    );
    if (error) throw new BadRequestException(error.message);
    return {
      ...computed,
      corridorId: null,
      corridorName: null,
      compatibleStops: (data ?? []).map((stop) => ({
        stopId: stop.stop_id,
        externalId: stop.external_id,
        name: stop.name,
        address: stop.address,
        municipality: stop.municipality,
        location: { lat: Number(stop.lat), lng: Number(stop.lng) },
        distanceFromRouteMeters: Math.round(Number(stop.distance_from_route_m)),
        routeFraction: Number(stop.route_fraction),
      })),
    };
  }

  async corridors(user: AuthenticatedUser) {
    const client = this.client(user);
    const [corridors, stops] = await Promise.all([
      client
        .from('transport_corridors')
        .select('*')
        .eq('active', true)
        .order('display_order'),
      client
        .from('transport_stops')
        .select('*')
        .eq('active', true)
        .order('corridor_order'),
    ]);
    if (corridors.error || stops.error)
      throw new BadRequestException(
        'No se pudo cargar el catálogo de avenidas',
      );
    return (corridors.data ?? []).map((corridor) => ({
      corridorId: corridor.corridor_id,
      name: corridor.name,
      code: corridor.code,
      direction: corridor.direction,
      stops: (stops.data ?? [])
        .filter((stop) => stop.corridor_id === corridor.corridor_id)
        .map((stop) => ({
          stopId: stop.stop_id,
          externalId: stop.external_id,
          name: stop.name,
          address: stop.address,
          municipality: stop.municipality,
          location: { lat: Number(stop.latitude), lng: Number(stop.longitude) },
          direction: stop.direction ?? corridor.direction,
          active: stop.active,
          stopType: stop.stop_type,
          source: stop.source,
          stopOrder: Number(stop.corridor_order),
        })),
    }));
  }

  private async computeCorridor(
    user: AuthenticatedUser,
    dto: RoutePreviewRequestDto,
  ) {
    const corridor = (await this.corridors(user)).find(
      (item) => item.corridorId === dto.corridorId,
    );
    if (!corridor?.stops.length)
      throw new BadRequestException('La avenida no tiene paradas activas');
    const path = corridor.stops.map((stop) => stop.location);
    const endpoint = projectToPath(dto.destination, path);
    // Include the nearest catalog stop, but never silently extend to the whole avenue.
    const nearest = corridor.stops.reduce(
      (best, stop) =>
        projectToPath(stop.location, path).progress <= endpoint.progress + 500
          ? stop
          : best,
      corridor.stops[0],
    );
    const viable = corridor.stops.filter(
      (stop) => stop.stopOrder <= nearest.stopOrder,
    );
    const chosen = dto.transportStopIds;
    if (
      chosen &&
      (!chosen.length ||
        new Set(chosen).size !== chosen.length ||
        chosen.some((id) => !viable.some((stop) => stop.stopId === id)))
    ) {
      throw new BadRequestException(
        'Selecciona paradas activas de la avenida que estén dentro del trayecto',
      );
    }
    // Catalog references guide the selected avenue. Passing a reference never
    // enables it for passengers; only explicit selected IDs are persisted.
    const waypoints = viable;
    if (waypoints.length > 23)
      throw new BadRequestException(
        'Selecciona como máximo 23 paradas para este viaje',
      );
    const preview = await this.maps.routePreview(
      dto.origin,
      dto.destination,
      dto.departureTime,
      waypoints.map((stop) => stop.location),
    );
    if (!preview)
      throw new BadRequestException(
        'Google Maps no encontró una ruta para la avenida seleccionada',
      );
    const routeGeoJson = decodeGooglePolyline(preview.encodedPolyline);
    const routePath = routeGeoJson.coordinates.map(([lng, lat]) => ({
      lat,
      lng,
    }));
    return {
      preview,
      routeGeoJson,
      corridorId: corridor.corridorId,
      corridorName: corridor.name,
      compatibleStops: viable.map((stop) => {
        const projection = projectToPath(stop.location, routePath);
        return {
          ...stop,
          distanceFromRouteMeters: Math.round(projection.distance),
          routeFraction:
            projection.total > 0 ? projection.progress / projection.total : 0,
        };
      }),
    };
  }

  async publicationStops(
    user: AuthenticatedUser,
    corridorId: string,
    transportStopIds?: string[],
  ) {
    if (!corridorId || !transportStopIds?.length)
      throw new BadRequestException(
        'Selecciona una avenida y al menos una parada de descenso',
      );
    const corridor = (await this.corridors(user)).find(
      (item) => item.corridorId === corridorId,
    );
    if (
      !corridor ||
      new Set(transportStopIds).size !== transportStopIds.length ||
      transportStopIds.some(
        (id) => !corridor.stops.some((stop) => stop.stopId === id),
      )
    ) {
      throw new BadRequestException(
        'Las paradas seleccionadas no pertenecen a una avenida activa',
      );
    }
    const campus = await this.campusDepartureStop(user);
    return [
      campus,
      ...corridor.stops
        .filter((stop) => transportStopIds.includes(stop.stopId))
        .map((stop) => stop.stopId),
    ];
  }

  async listFavorites(user: AuthenticatedUser) {
    const { data, error } = await this.client(user)
      .from('favorite_routes')
      .select(
        `*, corridor:transport_corridors(name), favorite_route_stops(
          stop_order, route_fraction,
          transport_stop:transport_stops(
            stop_id, external_id, name, address, municipality,
            latitude, longitude, active, stop_type, corridor_id, direction
          )
        )`,
      )
      .order('updated_at', { ascending: false });
    if (error) throw new BadRequestException(error.message);
    const rows = (data ?? []) as unknown as FavoriteJoinRow[];
    return rows.map((route) => this.mapFavorite(route));
  }

  async findFavorite(user: AuthenticatedUser, routeId: string) {
    const favorites = await this.listFavorites(user);
    const favorite = favorites.find((route) => route.routeId === routeId);
    if (!favorite) throw new NotFoundException('Ruta favorita no encontrada');
    return favorite;
  }

  createFavorite(user: AuthenticatedUser, dto: SaveFavoriteRouteDto) {
    return this.saveFavorite(user, dto);
  }

  updateFavorite(
    user: AuthenticatedUser,
    routeId: string,
    dto: SaveFavoriteRouteDto,
  ) {
    return this.saveFavorite(user, dto, routeId);
  }

  async deleteFavorite(user: AuthenticatedUser, routeId: string) {
    if (this.pilot?.enabled) {
      await this.pilot.routeRpc(user.id, 'delete_favorite_route', [routeId]);
      return { success: true };
    }
    const { error } = await this.client(user).rpc('delete_favorite_route', {
      p_route_id: routeId,
    });
    if (error) throw new BadRequestException(error.message);
    return { success: true };
  }

  async compute(dto: RoutePreviewRequestDto) {
    const preview = await this.maps.routePreview(
      dto.origin,
      dto.destination,
      dto.departureTime,
    );
    if (!preview) {
      throw new BadRequestException(
        'Google Maps no encontró una ruta conducible',
      );
    }
    return {
      preview,
      routeGeoJson: decodeGooglePolyline(preview.encodedPolyline),
    };
  }

  private async saveFavorite(
    user: AuthenticatedUser,
    dto: SaveFavoriteRouteDto,
    routeId?: string,
  ) {
    const { selectedStops, computed } = await this.publicationRoute(user, {
      routeOption: dto.routeOption,
      corridorId: dto.corridorId,
      destination: dto.destination,
      transportStopIds: dto.transportStopIds,
    });
    const payload = {
      route_id: routeId,
      name: dto.name,
      corridor_id: dto.routeOption ? null : dto.corridorId,
      origin_place_id: CAMPUS_ORIGIN.placeId,
      origin_address: CAMPUS_ORIGIN.address,
      origin_lat: CAMPUS_ORIGIN.lat,
      origin_lng: CAMPUS_ORIGIN.lng,
      destination_place_id: dto.destination.placeId,
      destination_address: dto.destination.address,
      destination_lat: dto.destination.lat,
      destination_lng: dto.destination.lng,
      default_vehicle_id: dto.defaultVehicleId,
      default_available_seats: dto.defaultAvailableSeats,
      default_price_per_seat: RIDE_FARE_CENTS / 100,
      transport_stop_ids: selectedStops,
      route_geojson: computed.routeGeoJson,
    };
    if (this.pilot?.enabled)
      return {
        routeId: await this.pilot.routeRpc(user.id, 'upsert_favorite_route', [
          payload,
        ]),
      };
    const { data, error } = await this.client(user).rpc(
      'upsert_favorite_route',
      { p_payload: payload },
    );
    if (error) throw new BadRequestException(error.message);
    return { routeId: data };
  }

  private mapFavorite(route: FavoriteJoinRow) {
    const stops = (route.favorite_route_stops ?? [])
      .map((item) => {
        const stop = Array.isArray(item.transport_stop)
          ? item.transport_stop[0]
          : item.transport_stop;
        // The ITNL departure is implicit; a favorite lists only its drop-offs.
        return stop &&
          !stop.external_id?.startsWith(CAMPUS_STOP_PREFIX) &&
          (!route.corridor_id || stop.corridor_id === route.corridor_id)
          ? {
              stopId: stop.stop_id,
              externalId: stop.external_id,
              name: stop.name,
              address: stop.address,
              municipality: stop.municipality,
              location: {
                lat: Number(stop.latitude),
                lng: Number(stop.longitude),
              },
              active: Boolean(stop.active),
              stopOrder: Number(item.stop_order),
              routeFraction: Number(item.route_fraction),
            }
          : null;
      })
      .filter((stop) => stop !== null)
      .sort((a, b) => a.stopOrder - b.stopOrder);
    return {
      routeId: route.route_id,
      corridorId: route.corridor_id,
      corridorName:
        (Array.isArray(route.corridor) ? route.corridor[0] : route.corridor)
          ?.name ?? null,
      name: route.name,
      origin: {
        placeId: route.origin_place_id,
        address: route.origin_address,
        lat: Number(route.origin_lat),
        lng: Number(route.origin_lng),
      },
      destination: {
        placeId: route.destination_place_id,
        address: route.destination_address,
        lat: Number(route.destination_lat),
        lng: Number(route.destination_lng),
      },
      defaults: {
        vehicleId: route.default_vehicle_id,
        availableSeats: route.default_available_seats,
        pricePerSeatCents: RIDE_FARE_CENTS,
      },
      stops,
      hasStaleStops: stops.some((stop) => !stop.active),
      createdAt: route.created_at,
      updatedAt: route.updated_at,
    };
  }

  private client(user: AuthenticatedUser): RoutesClient {
    return this.supabase.forUser(user.accessToken);
  }
}
