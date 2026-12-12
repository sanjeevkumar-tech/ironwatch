import { registerAs } from '@nestjs/config';

export default registerAs('app', () => ({
  name: process.env.APP_NAME || 'Webyne IronWatch',
  version: process.env.APP_VERSION || '1.0.0',
  port: parseInt(process.env.BACKEND_PORT || '4000', 10),
  host: process.env.BACKEND_HOST || '0.0.0.0',
  apiPrefix: process.env.API_PREFIX || 'api/v1',
  url: process.env.APP_URL || 'http://localhost:3000',
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:3000',
  sessionSecret: process.env.SESSION_SECRET || 'nexusbmc-session-secret',
  encryptionKey: process.env.ENCRYPTION_KEY || '0'.repeat(64),
  bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS || '12', 10),
  rateLimitTtl: parseInt(process.env.RATE_LIMIT_TTL || '60', 10),
  // Per client IP and minute; an office behind one NAT address shares it, so it is generous and sensitive routes set their own
  rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX || '600', 10),
  uploadDir: process.env.UPLOAD_DIR || './uploads',
  maxUploadSizeMb: parseInt(process.env.MAX_UPLOAD_SIZE_MB || '500', 10),
  adminEmail: process.env.ADMIN_EMAIL || 'admin@nexusbmc.local',
  logLevel: process.env.LOG_LEVEL || 'debug',
  logFormat: process.env.LOG_FORMAT || 'json',
  logFileEnabled: process.env.LOG_FILE_ENABLED === 'true',
  logFilePath: process.env.LOG_FILE_PATH || './logs/nexusbmc.log',
  prometheusEnabled: process.env.PROMETHEUS_ENABLED !== 'false',
  prometheusMetricsPath: process.env.PROMETHEUS_METRICS_PATH || '/metrics',
  bullBoardEnabled: process.env.BULL_BOARD_ENABLED !== 'false',
  bullBoardPath: process.env.BULL_BOARD_PATH || '/admin/queues',
}));
