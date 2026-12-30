import { Controller, Get, Header, NotFoundException, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { MetricsService } from './metrics.service';
import { Public } from '../../common/decorators/public.decorator';
import { safeEqual } from '../../common/utils/safe-equal';

/**
 * Whether a metrics request may be answered (IW-AUD-071). With METRICS_TOKEN set, only a scraper that
 * sends "Authorization: Bearer <token>". Without it, only outside production: there the endpoint is
 * off, so another container on the Docker network cannot read it either.
 */
export function metricsAccess(authorization: string | undefined, env: NodeJS.ProcessEnv = process.env): 'ok' | 'off' | 'denied' {
  const token = env.METRICS_TOKEN?.trim();
  if (!token) return env.NODE_ENV === 'production' ? 'off' : 'ok';
  const given = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : undefined;
  return safeEqual(token, given) ? 'ok' : 'denied';
}

@ApiExcludeController()
@Controller('metrics')
export class MetricsController {
  constructor(private readonly metricsService: MetricsService) {}

  // Public to the JWT guard: a Prometheus scraper has no user account; METRICS_TOKEN guards it instead
  @Get()
  @Public()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async getMetrics(@Req() req: Request, @Res() res: Response) {
    const access = metricsAccess(req.headers.authorization);
    if (access === 'off') throw new NotFoundException();
    if (access === 'denied') throw new UnauthorizedException('Metrics need the METRICS_TOKEN bearer token');
    const contentType = this.metricsService.getContentType();
    const metrics = await this.metricsService.getMetrics();
    res.setHeader('Content-Type', contentType);
    res.end(metrics);
  }
}
