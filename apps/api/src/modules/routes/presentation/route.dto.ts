import { Type } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsDateString,
  IsDefined,
  IsInt,
  IsOptional,
  IsObject,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { CoordinateDto } from '../../rides/presentation/ride.dto.js';
import { CAMPUS_ORIGIN } from '../domain/campus-origin.js';

export class RouteEndpointDto extends CoordinateDto {
  @IsString() @MinLength(1) @MaxLength(500) address!: string;
  @IsOptional() @IsString() @MaxLength(250) placeId?: string;
}

export class RoutePreviewRequestDto {
  @IsOptional() @IsUUID() corridorId?: string;
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  transportStopIds?: string[];
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => CoordinateDto)
  origin: CoordinateDto = Object.assign(new CoordinateDto(), {
    lat: CAMPUS_ORIGIN.lat,
    lng: CAMPUS_ORIGIN.lng,
  });
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => CoordinateDto)
  destination!: CoordinateDto;
  @IsOptional() @IsDateString() departureTime?: string;
}

/** Signed Google alternative returned by POST /routes/alternatives. */
export const ROUTE_OPTION_MAX_LENGTH = 64_000;

export class RouteAlternativesRequestDto {
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => CoordinateDto)
  destination!: CoordinateDto;
}

export class SaveFavoriteRouteDto {
  /** Legacy clients: avenue of the pilot catalog. New clients send routeOption. */
  @ValidateIf((dto: SaveFavoriteRouteDto) => !dto.routeOption)
  @IsUUID()
  corridorId?: string;
  @ValidateIf((dto: SaveFavoriteRouteDto) => !dto.corridorId)
  @IsString()
  @MinLength(1)
  @MaxLength(ROUTE_OPTION_MAX_LENGTH)
  routeOption?: string;
  @IsString() @MinLength(1) @MaxLength(80) name!: string;
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => RouteEndpointDto)
  origin: RouteEndpointDto = Object.assign(
    new RouteEndpointDto(),
    CAMPUS_ORIGIN,
  );
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => RouteEndpointDto)
  destination!: RouteEndpointDto;
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  transportStopIds?: string[];
  @IsOptional() @IsUUID() defaultVehicleId?: string;
  @IsOptional() @IsInt() @Min(1) @Max(20) defaultAvailableSeats?: number;
  // Accepted for compatibility with older clients. Favorites use the fixed fare.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(Math.floor(2_147_483_647 / 20))
  defaultPricePerSeatCents?: number;
}
