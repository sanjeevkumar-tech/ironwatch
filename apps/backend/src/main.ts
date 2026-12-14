import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { IoAdapter } from '@nestjs/platform-socket.io';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';

import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { CapturingLogger } from './common/ops/ops-registry';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { SecurityService } from './modules/security/security.service';
import { UploadsService } from './modules/upload-links/uploads.service';
import { apiNoStore } from './common/utils/no-store';
import { assertProductionSecrets } from './main.secrets';

async function bootstrap() {
  assertProductionSecrets();
  // Error lines are also kept for Tools → Error logs
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: new CapturingLogger() });

  // nginx (Docker network / localhost) terminates HTTPS: trust its X-Forwarded-* headers so
  // req.secure and req.ip reflect the browser's connection (secure cookies, rate limits, audit IPs).
  app.set('trust proxy', 'loopback, uniquelocal');

  // First middleware: refuse blocked IPs and watch for scanners (401/403/404 bursts)
  app.use(app.get(SecurityService).httpMiddleware());

  const configService = app.get(ConfigService);
  const logger = new (await import('@nestjs/common')).Logger('Bootstrap');

  const port = configService.get<number>('app.port', 4000);
  const apiPrefix = configService.get<string>('app.apiPrefix', 'api/v1');
  const corsOrigin = configService.get<string>('app.corsOrigin', 'http://localhost:3000');

  // Security middleware
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'https:'],
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );

  // API answers carry fleet data, tokens and credentials: never kept by the browser or a proxy.
  // Downloads and the console proxy that need something else set their own header later.
  app.use(apiNoStore(`/${apiPrefix.replace(/^\/+|\/+$/g, '')}/`));

  // Compression
  app.use(compression());

  // Cookie parser
  // No signed cookies are used, so no cookie secret (the old SESSION_SECRET copied JWT_REFRESH_SECRET, IW-AUD-058)
  app.use(cookieParser());

  // CORS
  app.enableCors({
    origin: corsOrigin.split(',').map((o) => o.trim()),
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Organization-Id'],
    exposedHeaders: ['X-Total-Count', 'X-Page', 'X-Limit', 'Content-Disposition'],
  });

  // API prefix
  app.setGlobalPrefix(apiPrefix);

  // Firmware and virtual-media images for BMCs: signed links, only while in use (IW-AUD-025)
  app.use('/uploads', app.get(UploadsService).middleware());

  // Global pipes
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
      disableErrorMessages: configService.get('NODE_ENV') === 'production',
    }),
  );

  // Global filters
  app.useGlobalFilters(new HttpExceptionFilter());

  // Global interceptors
  app.useGlobalInterceptors(new LoggingInterceptor(), new TransformInterceptor());

  // WebSocket adapter
  app.useWebSocketAdapter(new IoAdapter(app));

  // Swagger documentation
  if (configService.get('NODE_ENV') !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Webyne IronWatch API')
      .setDescription(
        'Enterprise Out-of-Band Infrastructure Management Platform API',
      )
      .setVersion('1.0')
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          name: 'JWT',
          description: 'Enter JWT token',
          in: 'header',
        },
        'JWT-auth',
      )
      .addCookieAuth('refresh_token')
      .addTag('Authentication', 'Auth endpoints')
      .addTag('Organizations', 'Organization management')
      .addTag('Users', 'User management')
      .addTag('Assets', 'Asset inventory')
      .addTag('Discovery', 'Network discovery')
      .addTag('IPMI', 'IPMI management')
      .addTag('Redfish', 'Redfish management')
      .addTag('Monitoring', 'System monitoring')
      .addTag('Alerts', 'Alert management')
      .addTag('Events', 'Event logs')
      .addTag('Firmware', 'Firmware management')
      .addTag('KVM', 'Remote KVM console')
      .addTag('Virtual Media', 'Virtual media management')
      .addTag('VMware', 'VMware integration')
      .addTag('Proxmox', 'Proxmox integration')
      .addTag('Audit', 'Audit logs')
      .addServer(`http://localhost:${port}`, 'Development')
      .build();

    const document = SwaggerModule.createDocument(app, swaggerConfig, {
      deepScanRoutes: true,
    });
    SwaggerModule.setup('docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
        tagsSorter: 'alpha',
        operationsSorter: 'alpha',
      },
      customSiteTitle: 'Webyne IronWatch API Docs',
    });

    logger.log(`Swagger docs available at http://localhost:${port}/docs`, 'Bootstrap');
  }

  await app.listen(port);
  logger.log(
    `Webyne IronWatch API running on http://localhost:${port}/${apiPrefix}`,
    'Bootstrap',
  );
  logger.log(`Environment: ${configService.get('NODE_ENV')}`, 'Bootstrap');
}

bootstrap();
