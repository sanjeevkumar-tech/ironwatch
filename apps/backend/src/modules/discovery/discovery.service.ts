import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Logger, Optional } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { AssetsService } from '../assets/assets.service';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { DiscoveryProtocol, OrgRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationDto, paginate } from '../../common/dto/pagination.dto';
import { Tracked } from '../../common/ops/ops-registry';
import { agentForAddress, isPrivateAddress, privateBmcRequiresAgent } from '../../common/utils/network-policy';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AccessService } from '../../common/access/access.service';

const BMC_TYPES = new Set(['BMC', 'IDRAC', 'ILO', 'OPENBMC']);
/** A scan that has not finished in this long is forgotten, so the block is scanned again */
const STUCK_MS = 2 * 3_600_000;

export interface CreateDiscoveryJobDto {
  name: string;
  cidrRange: string;
  protocols?: string[];
  timeout?: number;
  ports?: number[];
  /** Scan a private network through this DC agent */
  agentId?: string;
}

/**
 * Ports a scan may check: the ones servers are managed on (SSH, web, IPMI, VNC). Anything else in a
 * request is dropped, so a scan cannot be used to look for other services (IW-AUD-015).
 */
export const DISCOVERY_PORTS = [22, 80, 443, 623, 5900, 5901, 8080, 8443];
/** A scan from the IronWatch server itself (no DC agent) covers at most a /24, and only an admin starts one. */
const DIRECT_MIN_PREFIX = 24;

export interface DiscoveryActor {
  isSuperAdmin?: boolean;
  orgRole?: OrgRole;
}

/** The requested ports that are on DISCOVERY_PORTS; the default set when none are. */
export function scanPorts(requested: unknown): number[] {
  const wanted = Array.isArray(requested) ? requested.map(Number).filter((p) => DISCOVERY_PORTS.includes(p)) : [];
  return wanted.length ? [...new Set(wanted)] : [623, 443, 22, 80];
}

const ipNum = (ip: string) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
/** Is every address of cidr inside net (both a.b.c.d/n)? */
export function cidrWithin(cidr: string, net: string) {
  const [a, pa] = cidr.split('/');
  const [b, pb] = net.split('/');
  const p1 = Number(pa ?? 32);
  const p2 = Number(pb ?? 32);
  if (p1 < p2) return false;
  const size = 2 ** (32 - p2);
  return Math.floor(ipNum(a) / size) === Math.floor(ipNum(b) / size);
}

@Injectable()
export class DiscoveryService {
  private readonly logger = new Logger(DiscoveryService.name);

  private scanning = false;

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue('discovery') private readonly discoveryQueue: Queue,
    @Optional() private readonly assets?: AssetsService,
    @Optional() private readonly tunnel?: AgentTunnelService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly access?: AccessService,
  ) {}

  async createJob(orgId: string, dto: CreateDiscoveryJobDto, userId: string, subnetId?: string, actor?: DiscoveryActor) {
    const cidr = String(dto.cidrRange ?? '').trim();
    if (!/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/.test(cidr)) throw new BadRequestException('Enter the network to scan, e.g. 10.12.14.0/24');
    const base = cidr.split('/')[0];
    const prefix = Number(cidr.split('/')[1]);
    let agentId: string | undefined;
    if (dto.agentId) {
      // Through a DC agent: only networks that agent is allowed to reach, at most 1024 addresses
      const agent = await this.prisma.agent.findFirst({ where: { id: dto.agentId, organizationId: orgId }, select: { id: true, name: true, allowedNetworks: true } });
      if (!agent) throw new BadRequestException('DC agent not found');
      if (prefix < 22) throw new BadRequestException('Through a DC agent, scan at most a /22 (1024 addresses) at a time');
      if (agent.allowedNetworks.length && !agent.allowedNetworks.some((n) => cidrWithin(cidr, n))) {
        throw new BadRequestException(`DC agent "${agent.name}" may only reach ${agent.allowedNetworks.join(', ')}; ${cidr} is outside that`);
      }
      agentId = agent.id;
    } else if (privateBmcRequiresAgent() && isPrivateAddress(base)) {
      // Scanning a private network from the cloud server would mean a direct route to it
      throw new BadRequestException(`${cidr} is a private network: choose the DC agent that sits in that network under "Scan through".`);
    }
    if (!agentId && actor) {
      // From the IronWatch server the probes go out to the internet in IronWatch's name (IW-AUD-015)
      const admin = actor.isSuperAdmin || actor.orgRole === OrgRole.OWNER || actor.orgRole === OrgRole.ADMIN;
      if (!admin) throw new ForbiddenException('Only an admin can scan a network from the IronWatch server. Scan through a DC agent instead.');
      if (!(prefix >= DIRECT_MIN_PREFIX && prefix <= 32)) {
        throw new BadRequestException(`From the IronWatch server, scan at most a /${DIRECT_MIN_PREFIX} (256 addresses) at a time`);
      }
    }
    const validProtocols = new Set(Object.values(DiscoveryProtocol));
    const protocols = (dto.protocols ?? ['IPMI', 'REDFISH', 'SSH'])
      .map((p) => p.toUpperCase())
      .filter((p): p is DiscoveryProtocol => validProtocols.has(p as DiscoveryProtocol));

    const job = await this.prisma.discoveryJob.create({
      data: {
        name: dto.name,
        cidrRange: cidr,
        protocols,
        status: 'PENDING',
        organizationId: orgId,
        createdById: userId,
        ...(subnetId && { subnetId }),
        options: { timeout: dto.timeout ?? 5000, ports: scanPorts(dto.ports), ...(agentId && { agentId }) },
      },
    });

    return job;
  }

  // ── Managed IP blocks: automatic scans ─────────────────────────────────────

  /** Every managed block that is due is scanned: through the DC agent of its network, or from IronWatch when public. */
  @Interval(10 * 60_000)
  @Tracked('Network discovery: scan managed IP blocks', 'every 10 min')
  async scanDueSubnets() {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const subnets = await this.prisma.subnet.findMany({ where: { scanEnabled: true } });
      let started = 0;
      for (const s of subnets) {
        if (s.lastScanAt && Date.now() - s.lastScanAt.getTime() < s.scanEveryHours * 3_600_000) continue;
        try {
          started += (await this.scanSubnet(s)).length;
        } catch (err) {
          this.logger.warn(`Block ${s.cidr}: not scanned: ${err instanceof Error ? err.message : err}`);
        }
      }
      if (started) this.logger.log(`Network discovery: ${started} scan(s) of managed blocks started`);
      return { started };
    } finally {
      this.scanning = false;
    }
  }

  /** "Scan now" on a managed block. */
  async scanSubnetNow(subnetId: string, orgId: string) {
    const s = await this.prisma.subnet.findFirst({ where: { id: subnetId, organizationId: orgId } });
    if (!s) throw new NotFoundException('Subnet not found');
    const jobs = await this.scanSubnet(s, true);
    return { started: jobs.length, jobs: jobs.map((j) => ({ id: j.id, cidrRange: j.cidrRange })) };
  }

  /**
   * Starts the scan(s) of one block. A private block goes through the DC agent whose ALLOW_NETWORKS hold it; a block
   * larger than a /22 is scanned as the agent's networks inside it (an agent only sees those anyway). Returns the jobs
   * started: none when a scan is still running or nothing can reach the block (explained when `explain`).
   */
  private async scanSubnet(s: { id: string; organizationId: string; cidr: string }, explain = false) {
    const refuse = (why: string): never[] => {
      if (explain) throw new BadRequestException(why);
      this.logger.debug(`Block ${s.cidr}: ${why}`);
      return [];
    };
    const running = await this.prisma.discoveryJob.findFirst({ where: { subnetId: s.id, status: { in: ['PENDING', 'RUNNING'] } }, select: { id: true, lastRunAt: true, createdAt: true } });
    if (running) {
      const since = (running.lastRunAt ?? running.createdAt).getTime();
      if (Date.now() - since < STUCK_MS) {
        if (explain) throw new ConflictException('A scan of this block is still running');
        return [];
      }
      await this.prisma.discoveryJob.update({ where: { id: running.id }, data: { status: 'FAILED', errorMessage: 'Did not finish in 2 hours' } });
    }
    const [base, prefixText] = s.cidr.split('/');
    const prefix = Number(prefixText);
    let ranges: string[] = [s.cidr];
    let agentId: string | undefined;
    if (isPrivateAddress(base)) {
      const agents = await this.prisma.agent.findMany({ where: { organizationId: s.organizationId }, select: { id: true, name: true, allowedNetworks: true } });
      // The agent whose networks hold the block, or (block larger than the agent's networks) one with networks inside it
      const agent = agentForAddress(agents, base) ?? agents.find((a) => a.allowedNetworks.some((n) => cidrWithin(n, s.cidr)));
      if (!agent) return refuse(`No DC agent is set up for ${s.cidr}: add one whose ALLOW_NETWORKS include it`);
      if (!this.tunnel?.isOnline(agent.id)) return refuse(`The DC agent "${agent.name}" for ${s.cidr} is offline`);
      if (prefix < 22) {
        ranges = agent.allowedNetworks.filter((n) => cidrWithin(n, s.cidr) && Number(n.split('/')[1]) >= 22);
        if (!ranges.length) return refuse(`${s.cidr} is larger than a /22 and the DC agent "${agent.name}" lists no network inside it that is a /22 or smaller`);
      }
      agentId = agent.id;
    } else if (prefix < 22) {
      return refuse(`${s.cidr} is larger than a /22 (1024 addresses): split it into smaller blocks to scan it`);
    }
    const admin = await this.prisma.organizationMember.findFirst({ where: { organizationId: s.organizationId, isActive: true, role: { in: ['OWNER', 'ADMIN'] } }, orderBy: { joinedAt: 'asc' }, select: { userId: true } });
    if (!admin) return refuse('No administrator in this organization to own the scan');
    const jobs = [];
    for (const range of ranges) {
      const job = await this.createJob(
        s.organizationId,
        { name: range === s.cidr ? `Auto scan ${s.cidr}` : `Auto scan ${range} (of ${s.cidr})`, cidrRange: range, agentId, protocols: ['ICMP', 'IPMI', 'REDFISH', 'SSH'] },
        admin.userId,
        s.id,
      );
      await this.runJob(job.id, s.organizationId);
      jobs.push(job);
    }
    await this.prisma.subnet.update({ where: { id: s.id }, data: { lastScanAt: new Date(), lastScanJobId: jobs[jobs.length - 1]?.id ?? null } });
    return jobs;
  }

  /** After a scan of a managed block with autoImport: every new device becomes a discovered asset, and people are told. */
  private async afterScan(jobId: string) {
    const job = await this.prisma.discoveryJob.findUnique({ where: { id: jobId }, select: { id: true, organizationId: true, cidrRange: true, subnetId: true } });
    if (!job?.subnetId) return;
    const subnet = await this.prisma.subnet.findUnique({ where: { id: job.subnetId }, select: { autoImport: true, cidr: true } });
    if (!subnet?.autoImport) return;
    const results = await this.prisma.discoveryResult.findMany({
      where: { jobId, isOnline: true, importedAssetId: null },
      select: { id: true, ipAddress: true, detectedType: true, vendor: true, model: true, rawData: true },
    });
    const added: string[] = [];
    let unknown = 0;
    for (const r of results) {
      const raw = (r.rawData ?? {}) as { family?: string; confidence?: string };
      // Only a device that identified itself (Redfish, IPMI, a telling name) is added by itself; a host that merely
      // answers on 443 or 22 stays in the scan results as unknown, for a person to look at and import by hand
      if (raw.confidence === 'low') {
        unknown++;
        continue;
      }
      try {
        const out = (await this.importResult(r.id, job.organizationId)) as { alreadyExists?: boolean; alreadyImported?: boolean };
        if (out.alreadyExists || out.alreadyImported) continue;
        added.push(`${r.ipAddress} · ${raw.family ?? r.detectedType ?? 'unknown'}${[r.vendor, r.model].filter(Boolean).length ? ` (${[r.vendor, r.model].filter(Boolean).join(' ')})` : ''}${raw.confidence ? ` · ${raw.confidence} confidence` : ''}`);
      } catch (err) {
        this.logger.warn(`Scan ${jobId}: ${r.ipAddress} not added: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (unknown) this.logger.log(`Scan ${jobId}: ${unknown} unknown host(s) in ${job.cidrRange} left in the scan results (nothing identified itself)`);
    if (!added.length) return;
    this.logger.log(`Scan ${jobId}: ${added.length} new device(s) in ${job.cidrRange} added to the inventory`);
    await this.notifications
      ?.notifyOrganization(job.organizationId, {
        title: `${added.length} new device${added.length === 1 ? '' : 's'} found in ${job.cidrRange}`,
        message: `Added to Servers as discovered devices; open each one to add its login and details.\n${added.join('\n')}${unknown ? `\n${unknown} more host${unknown === 1 ? '' : 's'} answered without identifying themselves: see the scan results under Discovery.` : ''}`,
        severity: 'INFO',
        link: '/discovery',
        timestamp: new Date(),
      })
      .catch((err) => this.logger.warn(`Scan ${jobId}: notice not sent: ${err instanceof Error ? err.message : err}`));
  }

  private jobOptions(job: { options: unknown }): { timeout?: number; ports?: number[]; queueJobId?: string; agentId?: string } {
    return (job.options ?? {}) as { timeout?: number; ports?: number[]; queueJobId?: string; agentId?: string };
  }

  async runJob(id: string, orgId: string) {
    const job = await this.getJob(id, orgId);

    if (job.status === 'RUNNING') {
      return { message: 'Job is already running', job };
    }

    const opts = this.jobOptions(job);

    await this.prisma.discoveryJob.update({
      where: { id },
      data: { status: 'RUNNING', lastRunAt: new Date(), errorMessage: null },
    });

    const bullJob = await this.discoveryQueue.add(
      'scan',
      {
        jobId: id,
        orgId,
        cidrRange: job.cidrRange,
        protocols: job.protocols,
        timeout: opts.timeout ?? 5000,
        ports: opts.ports ?? [623, 443, 22, 80],
        agentId: opts.agentId,
      },
      {
        attempts: 1,
        removeOnComplete: false,
        removeOnFail: false,
      },
    );

    await this.prisma.discoveryJob.update({
      where: { id },
      data: { options: { ...opts, queueJobId: String(bullJob.id) } },
    });

    return { message: 'Discovery job started', jobId: id, queueJobId: bullJob.id };
  }

  async getJobs(orgId: string, pagination: PaginationDto) {
    const where = { organizationId: orgId };

    const [items, total] = await Promise.all([
      this.prisma.discoveryJob.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
        include: {
          _count: { select: { results: true } },
        },
      }),
      this.prisma.discoveryJob.count({ where }),
    ]);

    return paginate(items, total, pagination);
  }

  async getJob(id: string, orgId: string) {
    const job = await this.prisma.discoveryJob.findFirst({
      where: { id, organizationId: orgId },
      include: {
        _count: { select: { results: true } },
      },
    });

    if (!job) throw new NotFoundException('Discovery job not found');
    return job;
  }

  async cancelJob(id: string, orgId: string) {
    const job = await this.getJob(id, orgId);

    if (job.status !== 'RUNNING' && job.status !== 'PENDING') {
      return { message: 'Job is not running', status: job.status };
    }

    const queueJobId = this.jobOptions(job).queueJobId;
    if (queueJobId) {
      try {
        const bullJob = await this.discoveryQueue.getJob(queueJobId);
        if (bullJob) {
          await bullJob.discard();
          await bullJob.remove();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Failed to remove Bull job ${queueJobId}: ${msg}`);
      }
    }

    await this.prisma.discoveryJob.update({
      where: { id },
      data: { status: 'CANCELLED' },
    });

    return { message: 'Discovery job cancelled' };
  }

  async getResults(jobId: string, orgId: string, pagination: PaginationDto) {
    // Verify job belongs to org
    await this.getJob(jobId, orgId);

    const where = { jobId };

    const [items, total] = await Promise.all([
      this.prisma.discoveryResult.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.discoveryResult.count({ where }),
    ]);

    return paginate(items, total, pagination);
  }

  async markJobComplete(
    id: string,
    stats: { discovered: number; failed: number; skipped: number },
  ) {
    await this.prisma.discoveryJob.update({
      where: { id },
      data: {
        status: 'COMPLETED',
        discoveredHosts: stats.discovered,
        totalHosts: stats.discovered + stats.failed + stats.skipped,
      },
    });
    await this.afterScan(id);
  }

  async markJobFailed(id: string, error: string) {
    await this.prisma.discoveryJob.update({
      where: { id },
      data: { status: 'FAILED', errorMessage: error },
    });
  }

  async importResult(resultId: string, orgId: string) {
    // Adding a server is organization-wide: not for users limited to some servers (IW-AUD-065)
    await this.access?.assertUnrestricted();
    const result = await this.prisma.discoveryResult.findFirst({
      where: { id: resultId, job: { organizationId: orgId } },
    });
    if (!result) throw new NotFoundException('Discovery result not found');
    if (result.importedAssetId) {
      return { assetId: result.importedAssetId, alreadyImported: true };
    }

    // Already in IronWatch (same BMC or IP): link to it instead of adding a duplicate
    const existing = result.ipAddress
      ? await this.prisma.asset.findFirst({ where: { organizationId: orgId, OR: [{ ipmiAddress: result.ipAddress }, { ipAddress: result.ipAddress }] }, select: { id: true, hostname: true } })
      : null;
    if (existing) {
      await this.prisma.discoveryResult.update({ where: { id: resultId }, data: { importedAssetId: existing.id } });
      return { assetId: existing.id, alreadyExists: true, hostname: existing.hostname };
    }

    const job = await this.prisma.discoveryJob.findUnique({ where: { id: result.jobId }, select: { options: true } });
    const agentId = this.jobOptions(job ?? { options: {} }).agentId;
    const isBmc = BMC_TYPES.has(result.detectedType ?? '');
    const raw = (result.rawData ?? {}) as { family?: string; confidence?: string; evidence?: string[] };
    const asset = await this.prisma.asset.create({
      data: {
        hostname: result.hostname ?? (isBmc ? `${raw.family ?? result.model ?? 'BMC'} ${result.ipAddress}` : result.ipAddress) ?? 'unknown',
        ipAddress: result.ipAddress ?? undefined,
        // A BMC found by the scan is the server's management address, reached the way the scan reached it
        ...(isBmc && { ipmiAddress: result.ipAddress ?? undefined }),
        ...(agentId && { agentId }),
        assetType: result.detectedType ?? 'UNKNOWN',
        vendor: result.vendor ?? undefined,
        model: result.model ?? undefined,
        // Not "Online" until IronWatch has read it with its BMC login
        status: 'UNKNOWN',
        organizationId: orgId,
        // Found by a scan: a person still has to add the login and confirm what it is
        tags: ['discovered'],
        discoveredAt: new Date(),
        ...(raw.evidence?.length && { notes: `Found by network scan (${raw.confidence ?? 'low'} confidence): ${raw.evidence.join('; ')}` }),
      },
    });

    await this.prisma.discoveryResult.update({
      where: { id: resultId },
      data: { importedAssetId: asset.id },
    });

    return { assetId: asset.id };
  }

  /**
   * Undo an import: deletes the servers this scan created, but only those nobody has worked on yet (no login,
   * no hardware read). Servers that already existed and were only linked are never touched.
   */
  async removeImports(jobId: string, orgId: string, userId: string) {
    await this.access?.assertUnrestricted();
    await this.getJob(jobId, orgId);
    const results = await this.prisma.discoveryResult.findMany({ where: { jobId, importedAssetId: { not: null } }, select: { id: true, importedAssetId: true, processedAt: true } });
    let removed = 0;
    const kept: string[] = [];
    for (const r of results) {
      const asset = await this.prisma.asset.findFirst({
        where: { id: r.importedAssetId!, organizationId: orgId },
        select: { id: true, hostname: true, createdAt: true, _count: { select: { credentials: true } }, hardwareInventory: { select: { assetId: true } } },
      });
      if (!asset) {
        await this.prisma.discoveryResult.update({ where: { id: r.id }, data: { importedAssetId: null } });
        continue;
      }
      const createdByScan = !!r.processedAt && asset.createdAt >= r.processedAt;
      if (!createdByScan || asset._count.credentials > 0 || asset.hardwareInventory) {
        kept.push(asset.hostname ?? asset.id);
        continue;
      }
      if (this.assets) await this.assets.remove(asset.id, orgId, userId);
      else await this.prisma.asset.delete({ where: { id: asset.id } });
      await this.prisma.discoveryResult.update({ where: { id: r.id }, data: { importedAssetId: null } });
      removed++;
    }
    this.logger.log(`Scan ${jobId}: removed ${removed} imported servers, kept ${kept.length}`);
    return { removed, kept };
  }
}
