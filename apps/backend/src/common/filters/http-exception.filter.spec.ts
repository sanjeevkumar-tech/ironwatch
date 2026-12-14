import { ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { HttpExceptionFilter } from './http-exception.filter';

// ---------------------------------------------------------------------------
// Helpers to build a fake ArgumentsHost
// ---------------------------------------------------------------------------

function buildHost(url = '/api/test', method = 'GET') {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const getResponse = jest.fn().mockReturnValue({ status, json });
  const getRequest = jest.fn().mockReturnValue({ url, method });
  const switchToHttp = jest.fn().mockReturnValue({ getResponse, getRequest });
  return { switchToHttp } as unknown as ArgumentsHost;
}

function captureResponse(host: ArgumentsHost) {
  const httpCtx = (host.switchToHttp as jest.Mock)();
  const response = (httpCtx.getResponse as jest.Mock)();
  const statusFn = response.status as jest.Mock;
  const jsonFn = statusFn.mock.results[0]?.value?.json as jest.Mock | undefined;
  return { statusFn, jsonFn };
}

describe('HttpExceptionFilter', () => {
  let filter: HttpExceptionFilter;

  beforeEach(() => {
    filter = new HttpExceptionFilter();
  });

  it('handles HttpException with a string message and returns correct status', () => {
    const host = buildHost();
    filter.catch(new HttpException('Forbidden', HttpStatus.FORBIDDEN), host);

    const { statusFn } = captureResponse(host);
    expect(statusFn).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
  });

  it('sets success:false and the correct message on a standard HttpException', () => {
    const host = buildHost();
    filter.catch(new HttpException('Not Found', HttpStatus.NOT_FOUND), host);

    const { statusFn } = captureResponse(host);
    const jsonArg = (statusFn.mock.results[0].value.json as jest.Mock).mock.calls[0][0];
    expect(jsonArg.success).toBe(false);
    expect(jsonArg.message).toBe('Not Found');
    expect(jsonArg.statusCode).toBe(HttpStatus.NOT_FOUND);
  });

  it('extracts message from object-based HttpException response', () => {
    const host = buildHost();
    filter.catch(
      new HttpException({ message: 'Custom object error' }, HttpStatus.BAD_REQUEST),
      host,
    );

    const { statusFn } = captureResponse(host);
    const jsonArg = (statusFn.mock.results[0].value.json as jest.Mock).mock.calls[0][0];
    expect(jsonArg.message).toBe('Custom object error');
    expect(jsonArg.statusCode).toBe(HttpStatus.BAD_REQUEST);
  });

  it('returns message:"Validation failed" and populates errors[] for array messages', () => {
    const host = buildHost();
    filter.catch(
      new HttpException({ message: ['field is required', 'must be email'] }, HttpStatus.BAD_REQUEST),
      host,
    );

    const { statusFn } = captureResponse(host);
    const jsonArg = (statusFn.mock.results[0].value.json as jest.Mock).mock.calls[0][0];
    expect(jsonArg.message).toBe('Validation failed');
    expect(jsonArg.errors).toEqual(['field is required', 'must be email']);
  });

  it('maps Prisma P2002 (unique constraint) to HTTP 400 with duplicate-entry message', () => {
    const host = buildHost();
    const prismaError = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`email`)',
      { code: 'P2002', clientVersion: '5.0.0', meta: { target: ['email'] } },
    );
    filter.catch(prismaError, host);

    const { statusFn } = captureResponse(host);
    const jsonArg = (statusFn.mock.results[0].value.json as jest.Mock).mock.calls[0][0];
    expect(jsonArg.statusCode).toBe(HttpStatus.BAD_REQUEST);
    expect(jsonArg.message).toContain('email');
    expect(jsonArg.success).toBe(false);
  });

  it('maps Prisma P2025 (record not found) to HTTP 404', () => {
    const host = buildHost();
    const prismaError = new Prisma.PrismaClientKnownRequestError('Record not found', {
      code: 'P2025',
      clientVersion: '5.0.0',
    });
    filter.catch(prismaError, host);

    const { statusFn } = captureResponse(host);
    const jsonArg = (statusFn.mock.results[0].value.json as jest.Mock).mock.calls[0][0];
    expect(jsonArg.statusCode).toBe(HttpStatus.NOT_FOUND);
    expect(jsonArg.message).toBe('Record not found');
  });

  it('maps a generic Error to HTTP 500 with its message', () => {
    const host = buildHost();
    filter.catch(new Error('Something exploded'), host);

    const { statusFn } = captureResponse(host);
    const jsonArg = (statusFn.mock.results[0].value.json as jest.Mock).mock.calls[0][0];
    expect(jsonArg.statusCode).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(jsonArg.message).toBe('Something exploded');
    expect(jsonArg.success).toBe(false);
  });

  describe('in production (IW-AUD-054)', () => {
    const env = process.env.NODE_ENV;
    beforeEach(() => (process.env.NODE_ENV = 'production'));
    afterEach(() => (process.env.NODE_ENV = env));
    const body = (host: ArgumentsHost) => (captureResponse(host).statusFn.mock.results[0].value.json as jest.Mock).mock.calls[0][0];

    it('answers a server error with a reference, not its internal text', () => {
      const host = buildHost();
      filter.catch(new Error('connect ECONNREFUSED 10.0.0.5:5432 at /app/node_modules/pg/lib'), host);
      const b = body(host);
      expect(b.statusCode).toBe(500);
      expect(b.message).toMatch(/^Something went wrong on the server\. Reference: [0-9a-f]{12}$/);
      expect(b.reference).toMatch(/^[0-9a-f]{12}$/);
      expect(JSON.stringify(b)).not.toContain('ECONNREFUSED');
    });

    it('names only user-facing fields in a duplicate error', () => {
      const dup = (target: string[]) => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '5', meta: { target } });
      let host = buildHost();
      filter.catch(dup(['email']), host);
      expect(body(host).message).toBe('A record with this email already exists');
      host = buildHost();
      filter.catch(dup(['organizationId', 'tokenHash']), host);
      expect(body(host).message).toBe('A record with these values already exists');
    });

    it('still passes on the message of an intended HTTP error', () => {
      const host = buildHost();
      filter.catch(new HttpException('Server not found', 404), host);
      expect(body(host).message).toBe('Server not found');
    });
  });

  it('includes the request path in the response body', () => {
    const host = buildHost('/api/v1/assets', 'DELETE');
    filter.catch(new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED), host);

    const { statusFn } = captureResponse(host);
    const jsonArg = (statusFn.mock.results[0].value.json as jest.Mock).mock.calls[0][0];
    expect(jsonArg.path).toBe('/api/v1/assets');
  });

  it('includes a timestamp ISO string in the response body', () => {
    const host = buildHost();
    filter.catch(new HttpException('Bad Request', HttpStatus.BAD_REQUEST), host);

    const { statusFn } = captureResponse(host);
    const jsonArg = (statusFn.mock.results[0].value.json as jest.Mock).mock.calls[0][0];
    expect(typeof jsonArg.timestamp).toBe('string');
    expect(() => new Date(jsonArg.timestamp)).not.toThrow();
  });
});
