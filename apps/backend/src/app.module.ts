import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { HttpThrottlerGuard } from './common/guards/http-throttler.guard';
import { ScheduleModule } from '@nestjs/schedule';
import { BullModule } from '@nestjs/bullmq';

import appConfig from './config/app.config';
import databaseConfig from './config/database.config';
import jwtConfig from './config/jwt.config';
import redisConfig from './config/redis.config';
import smtpConfig from './config/smtp.config';
import ldapConfig from './config/ldap.config';
import monitoringConfig from './config/monitoring.config';

import { PrismaModule } from './prisma/prisma.module';
import { AppController } from './app.controller';
import { HealthService } from './health.service';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { BmcAuditInterceptor } from './common/interceptors/bmc-audit.interceptor';
import { AppService } from './app.service';

import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { AssetsModule } from './modules/assets/assets.module';
import { DiscoveryModule } from './modules/discovery/discovery.module';
import { IpmiModule } from './modules/ipmi/ipmi.module';
import { RedfishModule } from './modules/redfish/redfish.module';
import { MonitoringModule } from './modules/monitoring/monitoring.module';
import { AlertingModule } from './modules/alerting/alerting.module';
import { EventLogsModule } from './modules/event-logs/event-logs.module';
import { FirmwareModule } from './modules/firmware/firmware.module';
import { KvmModule } from './modules/kvm/kvm.module';
import { VirtualMediaModule } from './modules/virtual-media/virtual-media.module';
import { VmwareModule } from './modules/vmware/vmware.module';
import { ProxmoxModule } from './modules/proxmox/proxmox.module';
import { AuditModule } from './modules/audit/audit.module';
import { MetricsModule } from './modules/metrics/metrics.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { MaintenanceModule } from './modules/maintenance/maintenance.module';
import { OnboardingModule } from './modules/onboarding/onboarding.module';
import { BrowserConsoleModule } from './modules/browser-console/browser-console.module';
import { EventsModule } from './modules/events/events.module';
import { SecurityModule } from './modules/security/security.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { ClientAccessModule } from './modules/client-access/client-access.module';
import { ConsoleShareModule } from './modules/console-share/console-share.module';
import { AccessModule } from './common/access/access.module';
import { CustomersModule } from './modules/customers/customers.module';
import { PortalModule } from './modules/portal/portal.module';
import { VaultModule } from './modules/vault/vault.module';
import { SlaModule } from './modules/sla/sla.module';
import { ApiKeysModule } from './modules/api-keys/api-keys.module';
import { LocationsModule } from './modules/locations/locations.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { IpamModule } from './modules/ipam/ipam.module';
import { ServicesModule } from './modules/services/services.module';
import { CatalogModule } from './modules/catalog/catalog.module';
import { SensorsModule } from './modules/sensors/sensors.module';
import { SystemModule } from './modules/system/system.module';
import { UploadsModule } from './modules/upload-links/uploads.module';
import { SwitchesModule } from './modules/switches/switches.module';
import { AgentsModule } from './modules/agents/agents.module';
import { BmcConsoleModule } from './modules/bmc-console/bmc-console.module';

@Module({
  imports: [
    AccessModule,
    // Configuration
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      expandVariables: true,
      load: [
        appConfig,
        databaseConfig,
        jwtConfig,
        redisConfig,
        smtpConfig,
        ldapConfig,
        monitoringConfig,
      ],
    }),

    // Rate limiting
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        throttlers: [
          {
            ttl: config.get<number>('app.rateLimitTtl', 60) * 1000,
            limit: config.get<number>('app.rateLimitMax', 100),
          },
        ],
      }),
    }),

    // Scheduling
    ScheduleModule.forRoot(),

    // Work queues (BullMQ). Own key prefix, so keys left by the old Bull queues are never read.
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        prefix: 'bullmq',
        connection: {
          host: config.get<string>('redis.host', 'localhost'),
          port: config.get<number>('redis.port', 6379),
          password: config.get<string>('redis.password'),
          db: config.get<number>('redis.db', 0),
        },
        defaultJobOptions: {
          removeOnComplete: 100,
          removeOnFail: 1000,
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 2000,
          },
        },
      }),
    }),

    // Core
    PrismaModule,
    EventsModule,
    SecurityModule,
    InventoryModule,
    ClientAccessModule,
    ConsoleShareModule,
    CustomersModule,
    PortalModule,
    VaultModule,
    SlaModule,
    ApiKeysModule,
    LocationsModule,
    DashboardModule,
    IpamModule,
    ServicesModule,
    CatalogModule,
    SensorsModule,
    SystemModule,
    UploadsModule,
    SwitchesModule,
    AgentsModule,
    BmcConsoleModule,

    // Feature modules
    AuthModule,
    UsersModule,
    OrganizationsModule,
    AssetsModule,
    DiscoveryModule,
    IpmiModule,
    RedfishModule,
    MonitoringModule,
    AlertingModule,
    EventLogsModule,
    FirmwareModule,
    KvmModule,
    VirtualMediaModule,
    VmwareModule,
    ProxmoxModule,
    AuditModule,
    MetricsModule,
    NotificationsModule,
    MaintenanceModule,
    OnboardingModule,
    BrowserConsoleModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    HealthService,
    // Audit trail for BMC operations (power, SEL, inventory, KVM, DC agents)
    { provide: APP_INTERCEPTOR, useClass: BmcAuditInterceptor },
    // Rate limits on every HTTP route (RATE_LIMIT_MAX per RATE_LIMIT_TTL per client IP; routes may set their own)
    { provide: APP_GUARD, useClass: HttpThrottlerGuard },
  ],
})
export class AppModule {}
