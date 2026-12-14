import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class PaginationDto {
  @ApiPropertyOptional({ description: 'Page number', default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ description: 'Items per page', default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ description: 'Search query' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ description: 'Sort field' })
  @IsOptional()
  @IsString()
  sortBy?: string;

  @ApiPropertyOptional({ description: 'Sort direction', enum: ['asc', 'desc'], default: 'desc' })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc' = 'desc';

  get skip(): number {
    return ((this.page || 1) - 1) * (this.limit || 20);
  }
}

/**
 * orderBy from the query, limited to columns the list may be sorted by (IW-AUD-051): sortBy went into
 * Prisma as given, so a list of users could be ordered by passwordHash or mfaSecret.
 */
export function sortOf(pagination: Pick<PaginationDto, 'sortBy' | 'sortOrder'>, allowed: readonly string[], fallback = 'createdAt') {
  const field = pagination.sortBy && allowed.includes(pagination.sortBy) ? pagination.sortBy : fallback;
  return { [field]: pagination.sortOrder === 'asc' ? 'asc' : 'desc' } as Record<string, 'asc' | 'desc'>;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export function paginate<T>(
  items: T[],
  total: number,
  pagination: PaginationDto,
): PaginatedResult<T> {
  const limit = pagination.limit || 20;
  return {
    items,
    total,
    page: pagination.page || 1,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}
