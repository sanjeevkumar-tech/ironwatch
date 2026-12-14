import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { redactUrl } from '../utils/redact-url';
import { randomBytes } from 'crypto';

/** Fields a duplicate-value error may name to the user; other column names stay inside (IW-AUD-054). */
const USER_FACING_FIELDS = new Set(['email', 'username', 'name', 'slug', 'hostname', 'serialNumber', 'ipAddress', 'ipmiAddress', 'macAddress', 'number', 'externalRef', 'cidr']);

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Internal server error';
    let errors: unknown = undefined;
    // Machine-readable reason the web app acts on, e.g. MFA_SETUP_REQUIRED
    let code: string | undefined;
    const production = process.env.NODE_ENV === 'production';
    // Ties the generic answer of a server error to its full entry in the server log
    let reference: string | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
      } else if (typeof exceptionResponse === 'object') {
        const resp = exceptionResponse as { message?: string | string[]; error?: string; code?: string };
        code = resp.code;
        if (Array.isArray(resp.message)) {
          message = 'Validation failed';
          errors = resp.message;
        } else {
          message = resp.message || exception.message;
        }
      }
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      status = HttpStatus.BAD_REQUEST;
      switch (exception.code) {
        case 'P2002': {
          const fields = ((exception.meta?.target as string[] | undefined) ?? []).filter((f) => !production || USER_FACING_FIELDS.has(f));
          message = fields.length ? `A record with this ${fields.join(', ')} already exists` : 'A record with these values already exists';
          break;
        }
        case 'P2025':
          status = HttpStatus.NOT_FOUND;
          message = 'Record not found';
          break;
        case 'P2003':
          message = 'Foreign key constraint violation';
          break;
        default:
          message = 'Database operation failed';
      }
    } else if (exception instanceof Prisma.PrismaClientValidationError) {
      status = HttpStatus.BAD_REQUEST;
      message = 'Invalid data provided';
    } else if (exception instanceof Error) {
      // Internal error text (library messages, SQL, paths) stays in the log in production (IW-AUD-054)
      message = exception.message;
    }

    let logged = message;
    if (status === HttpStatus.INTERNAL_SERVER_ERROR && production) {
      reference = randomBytes(6).toString('hex');
      logged = `${message} [ref ${reference}]`;
      message = `Something went wrong on the server. Reference: ${reference}`;
    }

    if (status === HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        `${request.method} ${redactUrl(request.url)} - ${status}: ${logged}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    } else {
      this.logger.warn(`${request.method} ${redactUrl(request.url)} - ${status}: ${message}`);
    }

    response.status(status).json({
      success: false,
      statusCode: status,
      message,
      errors,
      ...(code && { code }),
      ...(reference && { reference }),
      path: request.url,
      timestamp: new Date().toISOString(),
    });
  }
}
