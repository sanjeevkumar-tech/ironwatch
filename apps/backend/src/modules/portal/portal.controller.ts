import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn } from 'class-validator';
import type { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessService } from '../../common/access/access.service';
import { RequireAssetAction } from '../../common/access/asset-action.guard';
import { PortalRoute } from '../../common/decorators/portal-route.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrganizationId } from '../../common/decorators/organization.decorator';
import { AuditBmc } from '../../common/interceptors/bmc-audit.interceptor';
import { IpmiService } from '../ipmi/ipmi.service';
import { ConsoleShareService } from '../console-share/console-share.service';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import type { HwInventory } from '../inventory/inventory.normalizer';
import { publicOrigin } from '../../common/utils/public-origin';

const POWER = { on: 'power_on', off: 'power_off', restart: 'reset' } as const;

class PowerDto {
  @IsIn(Object.keys(POWER)) action: keyof typeof POWER;
}

/** Only what a customer needs about their server: never BMC addresses, credentials, agents or notes. */
const SAFE_FIELDS = {
  id: true,
  hostname: true,
  ipAddress: true,
  status: true,
  vendor: true,
  model: true,
  serialNumber: true,
  datacenter: true,
  lastSeenAt: true,
  suspendedAt: true,
  suspendReason: true,
  hardwareInventory: { select: { data: true, collectedAt: true } },
} as const;

function hardware(inv: Partial<HwInventory> | undefined) {
  if (!inv) return null;
  const cpus = inv.processors ?? [];
  const dimms = (inv.memory ?? []).filter((m) => m.populated);
  const drives = (inv.drives ?? []).filter((d) => d.state !== 'Absent');
  return {
    cpu: cpus[0]?.model ? `${cpus.length} × ${cpus[0].model}` : null,
    cores: cpus.reduce((s, p) => s + (p.cores ?? 0), 0) || null,
    ramGB: Math.round(dimms.reduce((s, m) => s + (m.sizeGiB ?? 0), 0)) || null,
    memory: inv.memorySummary ?? null,
    storageGB: Math.round(drives.reduce((s, d) => s + (d.capacityGB ?? 0), 0)) || null,
    drives: drives.length,
    health: inv.system?.health ?? null,
  };
}

/** The customer portal API: a customer sees and controls only their own servers. */
@ApiTags('Customer portal')
@ApiBearerAuth('JWT-auth')
@PortalRoute()
@Controller('portal')
export class PortalController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly ipmi: IpmiService,
    private readonly shares: ConsoleShareService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'Who is signed in and what they may do' })
  async me(@CurrentUser() user: JwtPayload, @OrganizationId() orgId: string) {
    const m = await this.prisma.organizationMember.findFirst({
      where: { userId: user.sub, organizationId: orgId, isActive: true },
      select: { role: true, customer: { select: { name: true, permissions: true, isActive: true } }, organization: { select: { name: true } } },
    });
    return {
      email: user.email,
      username: user.username,
      provider: m?.organization.name ?? null,
      customer: m?.customer?.isActive ? { name: m.customer.name, permissions: m.customer.permissions } : null,
      role: m?.role ?? null,
    };
  }

  @Get('servers')
  @ApiOperation({ summary: 'The servers this customer may see' })
  async servers(@OrganizationId() orgId: string) {
    const rows = await this.prisma.asset.findMany({
      where: { AND: [{ organizationId: orgId }, await this.access.assetWhere()] },
      select: SAFE_FIELDS,
      orderBy: { hostname: 'asc' },
      take: 500,
    });
    return rows.map(({ hardwareInventory, ...a }) => ({ ...a, hardware: hardware(hardwareInventory?.data as Partial<HwInventory> | undefined) }));
  }

  @Get('servers/:id')
  @RequireAssetAction('view', 'id')
  async server(@Param('id') id: string, @OrganizationId() orgId: string) {
    const a = await this.prisma.asset.findFirst({ where: { id, organizationId: orgId }, select: SAFE_FIELDS });
    if (!a) throw new NotFoundException('Server not found');
    const { hardwareInventory, ...rest } = a;
    return { ...rest, hardware: hardware(hardwareInventory?.data as Partial<HwInventory> | undefined), hardwareReadAt: hardwareInventory?.collectedAt ?? null };
  }

  @Get('servers/:id/power')
  @RequireAssetAction('view', 'id')
  @ApiOperation({ summary: 'Power state read from the BMC now' })
  async power(@Param('id') id: string, @OrganizationId() orgId: string) {
    const s = (await Promise.race([this.ipmi.getStatus(id, orgId), new Promise((r) => setTimeout(() => r(null), 50_000))])) as { powerState?: string } | null;
    return { powerState: s?.powerState ?? 'unknown' };
  }

  @AuditBmc({ action: 'PORTAL_POWER', assetParam: 'id', bodyFields: ['action'] })
  @Post('servers/:id/power')
  @RequireAssetAction('power', 'id')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @ApiOperation({ summary: 'Power on, power off or restart the server' })
  async setPower(@Param('id') id: string, @Body() dto: PowerDto, @OrganizationId() orgId: string) {
    const action = POWER[dto.action];
    if (!action) throw new BadRequestException('Unknown power action');
    const r = await this.ipmi.powerAction(id, orgId, action);
    return { done: true, message: (r as { message?: string }).message ?? 'Sent' };
  }

  @AuditBmc({ action: 'PORTAL_CONSOLE', assetParam: 'id' })
  @Post('servers/:id/console')
  @RequireAssetAction('kvm', 'id')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @ApiOperation({ summary: 'Open the server console: returns a 5-minute console link' })
  async console(@Param('id') id: string, @OrganizationId() orgId: string, @CurrentUser() user: JwtPayload, @Req() req: Request) {
    const origin = publicOrigin(req); // configuration, not the request's Host (IW-AUD-052)
    try {
      const share = await this.shares.create(id, orgId, user.sub, origin);
      return { url: share.url, minutes: share.minutes };
    } catch (err) {
      // Customers get a plain answer, not staff set-up steps
      if ((err as { response?: { code?: string } }).response?.code === 'CONSOLE_NOT_READY') {
        throw new BadRequestException('The online console is not available for this server yet. Please contact Webyne support if you need console access now.');
      }
      throw err;
    }
  }
}
