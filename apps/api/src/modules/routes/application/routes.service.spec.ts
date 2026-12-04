import { jest } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import type { SupabaseService } from '../../../infrastructure/supabase/supabase.service.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import type { GoogleMapsService } from '../../maps/infrastructure/google-maps.service.js';
import type { PilotDatabase } from '../../pilot/pilot.database.js';
import { CAMPUS_ORIGIN } from '../domain/campus-origin.js';
import type { SaveFavoriteRouteDto } from '../presentation/route.dto.js';
import type { ConfigService } from '@nestjs/config';
import { verifyRouteOption } from '../domain/route-option.js';
import { RoutesService } from './routes.service.js';

describe('RoutesService origin and failure safeguards', () => {
  const user: AuthenticatedUser = {
    id: 'driver-id',
    email: 'driver@example.com',
    accessToken: 'synthetic-access-token',
    userMetadata: {},
    appMetadata: {},
  };
  const historicalOrigin = {
    address: 'Salida histórica',
    placeId: 'historical-place',
    lat: 25.7,
    lng: -100.3,
  };
  const corridorId = '77777777-7777-4777-8777-777777777777';
  const dto: SaveFavoriteRouteDto = {
    corridorId,
    name: 'Ruta frecuente',
    origin: historicalOrigin,
    destination: { address: 'Destino', lat: 25.68, lng: -100.2 },
    transportStopIds: ['verified-stop'],
  };
  const preview = {
    // Geometría sintética válida; el proveedor se sustituye completamente.
    encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
    provider: 'google' as const,
    calculatedAt: '2026-10-07T12:00:00.000Z',
    distanceMeters: 1200,
    durationSeconds: 360,
    bounds: {
      northeast: { lat: 43.252, lng: -120.2 },
      southwest: { lat: 38.5, lng: -126.453 },
    },
  };

  function setup(usePilot = false) {
    const rpc =
      jest.fn<
        (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ data: unknown; error: { message: string } | null }>
      >();
    rpc.mockImplementation((name) =>
      Promise.resolve({
        data:
          name === 'find_compatible_transport_stops'
            ? [
                {
                  stop_id: 'verified-stop',
                  external_id: 'catalog-stop',
                  name: 'Parada verificada',
                  address: 'Avenida',
                  municipality: 'Guadalupe',
                  lat: 25.67,
                  lng: -100.24,
                  distance_from_route_m: 10,
                  route_fraction: 0.5,
                },
              ]
            : 'saved-favorite',
        error: null,
      }),
    );
    const forUser = jest.fn().mockReturnValue({ rpc });
    const routePreview = jest
      .fn<GoogleMapsService['routePreview']>()
      .mockResolvedValue(preview);
    const routeRpc = jest
      .fn<(actor: string, name: string, args: unknown[]) => Promise<string>>()
      .mockResolvedValue('saved-favorite');
    const service = new RoutesService(
      { forUser } as unknown as SupabaseService,
      { routePreview } as unknown as GoogleMapsService,
      usePilot
        ? ({ enabled: true, routeRpc } as unknown as PilotDatabase)
        : undefined,
    );
    const corridorSpy = jest.spyOn(service, 'corridors').mockResolvedValue([
      {
        corridorId: corridorId,
        name: 'Avenida',
        code: 'test',
        direction: null,
        stops: [
          {
            stopId: 'verified-stop',
            externalId: 'catalog-stop',
            name: 'Parada verificada',
            address: 'Avenida',
            municipality: 'Guadalupe',
            location: { lat: 25.67, lng: -100.24 },
            direction: null,
            active: true,
            stopOrder: 1,
            stopType: 'general',
            source: 'synthetic',
          },
        ],
      },
    ]);
    const publicationSpy = jest
      .spyOn(service, 'publicationStops')
      .mockResolvedValue(['campus-stop', 'verified-stop']);
    return {
      service,
      rpc,
      forUser,
      routePreview,
      routeRpc,
      corridorSpy,
      publicationSpy,
    };
  }

  it.each([
    ['create', false],
    ['update', false],
    ['create', true],
    ['update', true],
  ] as const)(
    '%s favorite forces campus geometry and address (private API: %s)',
    async (operation, usePilot) => {
      const { service, rpc, forUser, routePreview, routeRpc } = setup(usePilot);
      const result =
        operation === 'create'
          ? await service.createFavorite(user, {
              ...dto,
              defaultPricePerSeatCents: 4500,
            })
          : await service.updateFavorite(user, 'existing-favorite', {
              ...dto,
              defaultPricePerSeatCents: 4500,
            });
      expect(result).toEqual({ routeId: 'saved-favorite' });
      expect(routePreview).toHaveBeenCalledWith(
        CAMPUS_ORIGIN,
        dto.destination,
        undefined,
        [{ lat: 25.67, lng: -100.24 }],
      );
      const payload = usePilot
        ? routeRpc.mock.calls[0][2][0]
        : rpc.mock.calls.find(([name]) => name === 'upsert_favorite_route')?.[1]
            .p_payload;
      expect(payload).toMatchObject({
        origin_place_id: CAMPUS_ORIGIN.placeId,
        origin_address: CAMPUS_ORIGIN.address,
        origin_lat: CAMPUS_ORIGIN.lat,
        origin_lng: CAMPUS_ORIGIN.lng,
        transport_stop_ids: ['campus-stop', 'verified-stop'],
        corridor_id: corridorId,
        default_price_per_seat: 34,
      });
      expect(payload).toHaveProperty(
        'route_id',
        operation === 'update' ? 'existing-favorite' : undefined,
      );
      if (usePilot)
        expect(routeRpc).toHaveBeenCalledWith(
          user.id,
          'upsert_favorite_route',
          [payload],
        );
      if (!usePilot) expect(forUser).toHaveBeenCalledWith(user.accessToken);
      expect(dto.origin).toEqual(historicalOrigin);
    },
  );

  it('allows a favorite without optional vehicle, seats or price defaults', async () => {
    const { service, rpc } = setup();
    await expect(service.createFavorite(user, dto)).resolves.toEqual({
      routeId: 'saved-favorite',
    });
    const payload = rpc.mock.calls[0][1].p_payload as Record<string, unknown>;
    expect(payload.default_vehicle_id).toBeUndefined();
    expect(payload.default_available_seats).toBeUndefined();
    expect(payload.default_price_per_seat).toBe(34);
  });

  it('keeps the actual historical origin in a generic preview', async () => {
    const { service, routePreview } = setup();
    const departureTime = '2026-10-07T15:00:00Z';
    await expect(
      service.preview(user, {
        origin: historicalOrigin,
        destination: dto.destination,
        departureTime,
      }),
    ).resolves.toMatchObject({
      ...preview,
      compatibleStops: [{ stopId: 'verified-stop' }],
    });
    expect(routePreview).toHaveBeenCalledWith(
      historicalOrigin,
      dto.destination,
      departureTime,
    );
  });

  it('rejects a missing provider route with a controlled error before any database write', async () => {
    const { service, routePreview, rpc, routeRpc } = setup(true);
    routePreview.mockResolvedValue(null);
    await expect(service.createFavorite(user, dto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(rpc).not.toHaveBeenCalled();
    expect(routeRpc).not.toHaveBeenCalled();
  });

  it('keeps avenue guide points when the driver enables only its last stop', async () => {
    const { service, routePreview, corridorSpy } = setup();
    const locations = [
      { lat: 25.664, lng: -100.238 },
      { lat: 25.662, lng: -100.228 },
      { lat: 25.66, lng: -100.218 },
    ];
    const stops = locations.map((location, index) => ({
      stopId: `selected-${index}`,
      externalId: `catalog-${index}`,
      name: `Synthetic ${index}`,
      address: 'Avenida',
      municipality: 'Guadalupe',
      location,
      direction: null,
      active: true,
      stopOrder: index + 1,
      stopType: 'general',
      source: 'synthetic',
    }));
    corridorSpy.mockResolvedValue([
      {
        corridorId: corridorId,
        name: 'Avenida',
        code: 'test',
        direction: null,
        stops,
      },
    ]);
    await service.preview(user, {
      origin: CAMPUS_ORIGIN,
      destination: locations[2],
      corridorId: corridorId,
      transportStopIds: ['selected-2'],
    });
    expect(routePreview).toHaveBeenCalledWith(
      CAMPUS_ORIGIN,
      locations[2],
      undefined,
      locations,
    );
    await expect(
      service.preview(user, {
        origin: CAMPUS_ORIGIN,
        destination: locations[0],
        corridorId: corridorId,
        transportStopIds: ['selected-2'],
      }),
    ).rejects.toThrow('dentro del trayecto');
  });

  it('validates explicit selections and silently adds only the campus pickup', async () => {
    const { service, publicationSpy } = setup();
    publicationSpy.mockRestore();
    const campusId = 'campus-central';
    const campusQuery = {
      eq: jest.fn(),
      maybeSingle: jest
        .fn<() => Promise<{ data: { stop_id: string }; error: null }>>()
        .mockResolvedValue({ data: { stop_id: campusId }, error: null }),
    };
    campusQuery.eq.mockReturnValue(campusQuery);
    const supabaseClient = { from: () => ({ select: () => campusQuery }) };
    // The fixture supplies only the catalog lookup, without persistence calls.
    jest
      .spyOn(service as unknown as { client: () => unknown }, 'client')
      .mockReturnValue(supabaseClient);
    expect(
      await service.publicationStops(user, corridorId, ['verified-stop']),
    ).toEqual([campusId, 'verified-stop']);
    await expect(
      service.publicationStops(user, corridorId, []),
    ).rejects.toThrow('al menos una');
    await expect(
      service.publicationStops(user, corridorId, ['foreign-stop']),
    ).rejects.toThrow('avenida activa');
    await expect(
      service.publicationStops(user, corridorId, [
        'verified-stop',
        'verified-stop',
      ]),
    ).rejects.toThrow('avenida activa');
  });

  describe('Google alternatives without an avenue', () => {
    const secret = 'synthetic-route-secret';
    const config = {
      get: (key: string) =>
        key === 'ROUTE_OPTION_SECRET' ? secret : undefined,
    } as unknown as ConfigService;
    const alternative = (summary: string, encodedPolyline: string) => ({
      ...preview,
      encodedPolyline,
      summary,
    });

    function alternativesSetup() {
      const rpc =
        jest.fn<
          (
            name: string,
            args: Record<string, unknown>,
          ) => Promise<{ data: unknown; error: { message: string } | null }>
        >();
      rpc.mockImplementation((name) =>
        Promise.resolve({
          data:
            name === 'find_compatible_transport_stops'
              ? [
                  {
                    stop_id: 'campus-front',
                    external_id: 'krow-initial-stop-1',
                    name: 'ITNL',
                    address: null,
                    municipality: null,
                    lat: 25.664,
                    lng: -100.243,
                    distance_from_route_m: 5,
                    route_fraction: 0,
                  },
                  {
                    stop_id: 'route-stop',
                    external_id: 'catalog-stop',
                    name: 'Parada en la ruta',
                    address: 'Calle',
                    municipality: 'Guadalupe',
                    lat: 25.67,
                    lng: -100.22,
                    distance_from_route_m: 120.4,
                    route_fraction: 0.4,
                  },
                ]
              : 'saved-favorite',
          error: null,
        }),
      );
      const campusQuery = {
        eq: jest.fn(),
        maybeSingle: jest
          .fn<() => Promise<{ data: { stop_id: string }; error: null }>>()
          .mockResolvedValue({
            data: { stop_id: 'campus-central' },
            error: null,
          }),
      };
      campusQuery.eq.mockReturnValue(campusQuery);
      const forUser = jest.fn().mockReturnValue({
        rpc,
        from: () => ({ select: () => campusQuery }),
      });
      const routeAlternatives = jest
        .fn<GoogleMapsService['routeAlternatives']>()
        .mockResolvedValue([
          alternative('Av. Pablo Livas', '_p~iF~ps|U_ulLnnqC_mqNvxq`@'),
          alternative('Av. Benito Juárez', '_p~iF~ps|U_ulLnnqC'),
        ]);
      const routePreview = jest.fn<GoogleMapsService['routePreview']>();
      const service = new RoutesService(
        { forUser } as unknown as SupabaseService,
        { routeAlternatives, routePreview } as unknown as GoogleMapsService,
        undefined,
        config,
      );
      return { service, rpc, routeAlternatives, routePreview };
    }

    it('offers each Google alternative from the ITNL with its own drop-off stops', async () => {
      const { service, routeAlternatives } = alternativesSetup();
      const { options } = await service.alternatives(user, {
        destination: dto.destination,
      });
      expect(routeAlternatives).toHaveBeenCalledWith(
        CAMPUS_ORIGIN,
        dto.destination,
      );
      expect(options).toHaveLength(2);
      expect(options[0]).toMatchObject({
        optionId: 'route-1',
        summary: 'Av. Pablo Livas',
        compatibleStops: [
          { stopId: 'route-stop', distanceFromRouteMeters: 120 },
        ],
      });
      // ITNL departure references are never offered as drop-offs.
      expect(
        options[0].compatibleStops.some(
          (stop) => stop.stopId === 'campus-front',
        ),
      ).toBe(false);
      expect(verifyRouteOption(secret, options[1].routeOption).summary).toBe(
        'Av. Benito Juárez',
      );
    });

    it('publishes the chosen alternative unchanged, without asking Google again', async () => {
      const { service, routeAlternatives, routePreview } = alternativesSetup();
      const { options } = await service.alternatives(user, {
        destination: dto.destination,
      });
      routeAlternatives.mockClear();
      const resolved = await service.publicationRoute(user, {
        routeOption: options[1].routeOption,
        destination: dto.destination,
        transportStopIds: ['route-stop'],
      });
      expect(routeAlternatives).not.toHaveBeenCalled();
      expect(routePreview).not.toHaveBeenCalled();
      expect(resolved.selectedStops).toEqual(['campus-central', 'route-stop']);
      expect(resolved.computed).toMatchObject({
        corridorId: null,
        preview: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' },
      });
    });

    it('rejects tampered options, other destinations and missing stops', async () => {
      const { service } = alternativesSetup();
      const { options } = await service.alternatives(user, {
        destination: dto.destination,
      });
      const token = options[0].routeOption;
      await expect(
        service.publicationRoute(user, {
          routeOption: `${token.slice(0, -2)}xx`,
          destination: dto.destination,
          transportStopIds: ['route-stop'],
        }),
      ).rejects.toThrow('no es válida');
      await expect(
        service.publicationRoute(user, {
          routeOption: token,
          destination: { lat: 25.7, lng: -100.1 },
          transportStopIds: ['route-stop'],
        }),
      ).rejects.toThrow('otro destino');
      await expect(
        service.publicationRoute(user, {
          routeOption: token,
          destination: dto.destination,
          transportStopIds: [],
        }),
      ).rejects.toThrow('al menos una parada');
      await expect(
        service.publicationRoute(user, {
          routeOption: token,
          destination: dto.destination,
          transportStopIds: ['campus-central'],
        }),
      ).rejects.toThrow('salida del ITNL');
    });

    it('saves a favorite of an alternative without an avenue', async () => {
      const { service, rpc } = alternativesSetup();
      const { options } = await service.alternatives(user, {
        destination: dto.destination,
      });
      await service.createFavorite(user, {
        ...dto,
        corridorId: undefined,
        routeOption: options[0].routeOption,
        transportStopIds: ['route-stop'],
      });
      const payload = rpc.mock.calls.find(
        ([name]) => name === 'upsert_favorite_route',
      )?.[1].p_payload;
      expect(payload).toMatchObject({
        corridor_id: null,
        transport_stop_ids: ['campus-central', 'route-stop'],
        origin_lat: CAMPUS_ORIGIN.lat,
      });
    });
  });

  it('lists a favorite without an avenue with its drop-offs only', async () => {
    const stop = (id: string, external: string, order: number) => ({
      stop_order: order,
      route_fraction: order / 10,
      transport_stop: {
        stop_id: id,
        external_id: external,
        name: id,
        address: null,
        municipality: null,
        latitude: 25.67,
        longitude: -100.2,
        active: true,
        stop_type: 'general',
        corridor_id: null,
        direction: null,
      },
    });
    const order = jest.fn(() =>
      Promise.resolve({
        data: [
          {
            route_id: 'favorite',
            corridor_id: null,
            corridor: null,
            name: 'Casa',
            origin_place_id: null,
            origin_address: 'ITNL',
            origin_lat: 25.66,
            origin_lng: -100.24,
            destination_place_id: null,
            destination_address: 'Casa',
            destination_lat: 25.68,
            destination_lng: -100.2,
            default_vehicle_id: null,
            default_available_seats: null,
            default_price_per_seat: null,
            created_at: '',
            updated_at: '',
            favorite_route_stops: [
              stop('campus-central', 'krow-initial-stop-2', 1),
              stop('route-stop', 'catalog-stop', 2),
            ],
          },
        ],
        error: null,
      }),
    );
    const service = new RoutesService(
      {
        forUser: () => ({ from: () => ({ select: () => ({ order }) }) }),
      } as unknown as SupabaseService,
      {} as GoogleMapsService,
    );
    const [favorite] = await service.listFavorites(user);
    expect(favorite.corridorId).toBeNull();
    expect(favorite.stops.map((item) => item.stopId)).toEqual(['route-stop']);
  });
});
