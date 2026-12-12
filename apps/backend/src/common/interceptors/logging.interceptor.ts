import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import type { Request } from 'express';
import { redactUrl } from '../utils/redact-url';

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<Request>();
    const { method, ip } = request;
    // Invite / reset links, console shares and session tokens never reach the log (IW-AUD-026)
    const url = redactUrl(request.originalUrl ?? request.url);
    const userAgent = request.get('user-agent') || '';
    const userId = (request as { user?: { id?: string } }).user?.id;
    const start = Date.now();

    return next.handle().pipe(
      tap({
        next: () => {
          const response = context.switchToHttp().getResponse();
          const statusCode = response.statusCode;
          const duration = Date.now() - start;
          this.logger.log(
            `${method} ${url} ${statusCode} - ${duration}ms [${ip}] ${userId ? `[user:${userId}]` : ''} ${userAgent}`,
          );
        },
        error: (err) => {
          const duration = Date.now() - start;
          // Refusals and bad input (4xx) are normal; only server faults count as errors (and reach the error log)
          const status = typeof err?.getStatus === 'function' ? err.getStatus() : 500;
          const line = `${method} ${url} ${status} - ${duration}ms [${ip}] ${userId ? `[user:${userId}]` : ''}: ${err.message}`;
          if (status >= 500) this.logger.error(line);
          else this.logger.warn(line);
        },
      }),
    );
  }
}
