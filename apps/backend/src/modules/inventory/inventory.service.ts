import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AssetsService } from '../assets/assets.service';
import { CredentialsService } from '../assets/credentials.service';
import { RedfishService, describeAxiosError } from '../redfish/redfish.service';
import { diffInventory } from './inventory.history';
import { HardwareAlertsService } from './hardware-alerts.service';
import {
  emptyInventory,
  HwInventory,
  normalizeBoard,
  normalizeController,
  normalizeDrive,
  gpuFromPcie,
  HwPcieDevice,
  isGpuDevice,
  isGpuProcessor,
  normalizeGpuProcessor,
  normalizePcieDevice,
  normalizeHpeDrive,
  normalizeHpeLogicalDrive,
  normalizeFirmware,
  normalizeMemory,
  normalizeNic,
  normalizePowerSupply,
  normalizeProcessor,
  normalizeSystem,
  normalizeVolume,
  str,
  summarizeMemory,
} from './inventory.normalizer';

type R = Record<string, unknown>;
type Get = (path: string) => Promise<R>;

/** Refresh automatically during monitoring when the stored copy is older than this. */
const STALE_MS = 6 * 3_600_000;
/** Per request; iDRAC7 can need 30+ s for /Systems/System.Embedded.1 */
const INVENTORY_TIMEOUT_MS = 90_000;

const link = (v: unknown): string | null => {
  const id = v && typeof v === 'object' ? (v as R)['@odata.id'] : null;
  return typeof id === 'string' ? id : null;
};

async function mapLimit<T, U>(items: T[], limit: number, fn: (t: T) => Promise<U>): Promise<U[]> {
  const out: U[] = [];
  for (let k = 0; k < items.length; k += limit) {
    out.push(...(await Promise.all(items.slice(k, k + limit).map(fn))));
  }
  return out;
}

/**
 * Members of a Redfish collection with their properties. Uses $expand when the BMC supports it
 * (iDRAC 9, iLO 5+), otherwise reads each member, six at a time.
 */
async function members(get: Get, collection: string): Promise<R[]> {
  try {
    const expanded = await get(`${collection}?$expand=.($levels=1)`);
    const list = (expanded.Members as R[] | undefined) ?? [];
    if (list.length === 0 || list.every((m) => Object.keys(m).length > 2)) return list;
  } catch {
    // $expand not supported: fall through to one request per member
  }
  const col = await get(collection);
  const links = ((col.Members as R[] | undefined) ?? []).map(link).filter((l): l is string => !!l);
  const read = await mapLimit(links, 6, (l) => get(l).catch(() => null));
  return read.filter((r): r is R => !!r);
}

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);
  private readonly running = new Map<string, Promise<unknown>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly assets: AssetsService,
    private readonly credentials: CredentialsService,
    private readonly redfish: RedfishService,
    private readonly alerts: HardwareAlertsService,
  ) {}

  async get(assetId: string, orgId: string) {
    await this.assets.findOne(assetId, orgId); // org check
    const row = await this.prisma.hardwareInventory.findUnique({ where: { assetId } });
    return row ? { ...(row.data as unknown as HwInventory), collectedAt: row.collectedAt, errors: row.errors } : null;
  }

  /** Reads the whole inventory from the BMC now and stores it. One run per server at a time. */
  refresh(assetId: string, orgId: string) {
    const running = this.running.get(assetId);
    if (running) return running as ReturnType<InventoryService['collect']>;
    const p = this.collect(assetId, orgId).finally(() => this.running.delete(assetId));
    this.running.set(assetId, p);
    return p;
  }

  /** Hardware changes of one server, newest first (the first read is the baseline). */
  async history(assetId: string, orgId: string) {
    await this.assets.findOne(assetId, orgId); // org check
    return this.prisma.hardwareInventoryRevision.findMany({
      where: { assetId },
      orderBy: { collectedAt: 'desc' },
      take: 200,
      select: { id: true, collectedAt: true, baseline: true, changes: true },
    });
  }

  /** The whole inventory as it was read at one point in the history. */
  async revision(assetId: string, revisionId: string, orgId: string) {
    await this.assets.findOne(assetId, orgId);
    const rev = await this.prisma.hardwareInventoryRevision.findFirst({ where: { id: revisionId, assetId } });
    if (!rev) throw new NotFoundException('History entry not found');
    return rev;
  }

  /** Saves a history entry for the first read of a server and for every read that found different hardware. */
  private async recordHistory(
    assetId: string,
    previous: { data: Prisma.JsonValue; errors: Prisma.JsonValue } | null,
    inv: HwInventory,
    errors: Record<string, string>,
    orgId: string,
    hostname: string,
  ) {
    const changes = previous
      ? diffInventory(previous.data as Partial<HwInventory>, inv, previous.errors as Record<string, unknown>, errors)
      : [];
    const hasHistory = (await this.prisma.hardwareInventoryRevision.count({ where: { assetId } })) > 0;
    if (hasHistory && changes.length === 0) return;
    await this.prisma.hardwareInventoryRevision.create({
      data: { assetId, baseline: !hasHistory, changes: changes as unknown as Prisma.InputJsonValue, data: inv as unknown as Prisma.InputJsonValue },
    });
    if (changes.length) {
      this.logger.log(`Hardware changed on ${assetId}: ${changes.map((c) => `${c.component} ${c.item} ${c.action}`).join('; ')}`);
      if (hasHistory) await this.alerts.hardwareChanged(orgId, assetId, hostname, changes).catch((e) => this.logger.warn(`Hardware change notice failed: ${e}`));
    }
  }

  /** Called from monitoring: refresh in the background when missing or older than 6 hours. */
  async refreshIfStale(assetId: string, orgId: string) {
    const row = await this.prisma.hardwareInventory.findUnique({ where: { assetId }, select: { collectedAt: true } });
    if (row && Date.now() - row.collectedAt.getTime() < STALE_MS) return;
    void this.refresh(assetId, orgId).catch((e) => this.logger.debug(`Inventory for ${assetId} failed: ${e instanceof Error ? e.message : e}`));
  }

  /**
   * Every PCIe device the BMC lists: under the system (links or a collection) and under each chassis.
   * Read two at a time: AMI MegaRAC answers 403 to a burst of parallel reads. The first function of a
   * device is fetched when the class or vendor is not known yet.
   */
  private async pcieDevices(get: Get, system: R, systemPath: string): Promise<HwPcieDevice[]> {
    const paths = new Set<string>();
    let failure: unknown;
    const noteFailure = (e: unknown) => {
      const status = (e as { response?: { status?: number } })?.response?.status;
      if (status !== 404) failure = failure ?? e;
    };
    const expanded = new Map<string, R>();
    // A collection: $expand gives every member in one answer when the BMC supports it
    const collection = async (col: string) => {
      const x = await get(`${col}?$expand=.($levels=1)`).catch(() => null);
      const list = (x?.Members as R[] | undefined) ?? [];
      if (list.length && list.every((m) => Object.keys(m).length > 2)) {
        for (const m of list) {
          const l = link(m);
          if (l) {
            paths.add(l);
            expanded.set(l, m);
          }
        }
        return;
      }
      const plain = await get(col).catch((e: unknown) => (noteFailure(e), null));
      for (const l of ((plain?.Members as R[] | undefined) ?? []).map(link)) if (l) paths.add(l);
    };
    for (const l of Array.isArray(system.PCIeDevices) ? (system.PCIeDevices as R[]).map(link) : []) if (l) paths.add(l);
    if (!paths.size) await collection(`${systemPath}/PCIeDevices`);
    const chassisCol = await get('/Chassis').catch((e: unknown) => (noteFailure(e), null));
    for (const c of ((chassisCol?.Members as R[] | undefined) ?? []).map(link).filter((l): l is string => !!l)) {
      const chassis = await get(c).catch(() => null);
      if (!chassis) continue;
      for (const l of (((chassis.Links as R | undefined)?.PCIeDevices as R[] | undefined) ?? []).map(link)) if (l) paths.add(l);
      const colLink = link(chassis.PCIeDevices);
      if (colLink) await collection(colLink);
    }
    const devices = await mapLimit([...paths], 2, async (path) => {
      const d = expanded.get(path) ?? (await get(path).catch((e: unknown) => (noteFailure(e), null)));
      if (!d) return null;
      const quick = normalizePcieDevice(d, null);
      const wantFunction = !quick.deviceClass && (!quick.vendorId || ['10DE', '1002', '8086'].includes(quick.vendorId));
      const fnCol = wantFunction ? link(d.PCIeFunctions) : null;
      if (!fnCol) return quick;
      const col = await get(fnCol).catch(() => null);
      const first = link(((col?.Members as R[] | undefined) ?? [])[0]);
      const fn = first ? await get(first).catch(() => null) : null;
      return normalizePcieDevice(d, fn);
    });
    const out = devices.filter((d): d is NonNullable<typeof d> => !!d);
    if (!out.length && failure) throw failure;
    return out;
  }

  /** Drives and RAID sets of HPE Smart Array controllers (iLO 4/5 OEM tree). Quiet when the BMC has none. */
  private async hpeSmartStorage(get: Get, systemPath: string, inv: HwInventory) {
    const root = await get(`${systemPath}/SmartStorage`).catch(() => null);
    if (!root) return;
    const controllersLink = link((root.Links as R | undefined)?.ArrayControllers) ?? `${systemPath}/SmartStorage/ArrayControllers`;
    for (const ac of await members(get, controllersLink).catch(() => [] as R[])) {
      const name = str(ac.Model) ?? str(ac.Name) ?? `Array controller ${str(ac.Id) ?? ''}`.trim();
      inv.controllers.push({
        ...normalizeController(ac, `smartarray-${str(ac.Id) ?? inv.controllers.length}`),
        name,
        firmware: str((ac.FirmwareVersion as R | undefined)?.Current && ((ac.FirmwareVersion as R).Current as R).VersionString),
      });
      const links = (ac.Links as R | undefined) ?? {};
      const physical = link(links.PhysicalDrives) ? await members(get, link(links.PhysicalDrives)!).catch(() => [] as R[]) : [];
      physical.forEach((d) => inv.drives.push(normalizeHpeDrive(d)));
      const logical = link(links.LogicalDrives) ? await members(get, link(links.LogicalDrives)!).catch(() => [] as R[]) : [];
      for (const ld of logical) {
        const vol = normalizeHpeLogicalDrive(ld, name);
        const dataDrives = link((ld.Links as R | undefined)?.DataDrives);
        if (dataDrives) {
          const ids = (await members(get, dataDrives).catch(() => [] as R[])).map((d) => str(d.Location) ?? str(d.Id)).filter((x): x is string => !!x);
          vol.driveIds = ids;
        }
        inv.volumes.push(vol);
      }
    }
  }

  private async collect(assetId: string, orgId: string) {
    const asset = await this.assets.findOne(assetId, orgId);
    const creds = await this.credentials.findByAsset(assetId);
    if (!creds.some((c) => c.type === 'REDFISH')) {
      throw new BadRequestException('Hardware inventory needs a Redfish credential on this server (Credentials tab).');
    }

    // Generous timeout with one retry: old BMCs (iDRAC7/8, iLO 4) are slow to build the system resource
    const get = await this.redfish.openReader(assetId, orgId, { timeoutMs: INVENTORY_TIMEOUT_MS, retries: 1 });
    const inv = emptyInventory();
    const errors: Record<string, string> = {};
    const section = async (name: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        errors[name] = describeAxiosError(err, err instanceof Error ? err.message : String(err)).message;
      }
    };

    // System (Dell: /Systems/System.Embedded.1, HPE: /Systems/1, OpenBMC: /Systems/system)
    let systemPath = '/Systems/1';
    let system: R = {};
    await section('system', async () => {
      const systems = await get('/Systems');
      systemPath = link(((systems.Members as R[]) ?? [])[0]) ?? systemPath;
      system = await get(systemPath);
      inv.system = normalizeSystem(system);
    });

    await section('processors', async () => {
      const col = link(system.Processors) ?? `${systemPath}/Processors`;
      const all = await members(get, col);
      inv.processors = all.filter((p) => !p.ProcessorType || p.ProcessorType === 'CPU').map(normalizeProcessor);
      // Dell, HPE and Lenovo list GPUs here as processors of type GPU / Accelerator
      inv.gpus = all.filter(isGpuProcessor).map(normalizeGpuProcessor);
    });

    await section('memory', async () => {
      const col = link(system.Memory) ?? `${systemPath}/Memory`;
      inv.memory = (await members(get, col)).map(normalizeMemory).sort((a, b) => a.slot.localeCompare(b.slot, undefined, { numeric: true }));
      inv.memorySummary = summarizeMemory(inv.memory);
    });

    await section('storage', async () => {
      const col = link(system.Storage) ?? `${systemPath}/Storage`;
      let standardError: unknown;
      const standard = await members(get, col).catch((e: unknown) => {
        standardError = e;
        return [] as R[];
      });
      let drivesMissed = 0;
      let drivesListed = 0;
      for (const s of standard) {
        const inline = Array.isArray(s.StorageControllers) ? (s.StorageControllers as R[]) : [];
        inline.forEach((c, k) => inv.controllers.push(normalizeController(c, `${String(s.Id ?? 'storage')}-${k}`)));
        const driveLinks = (Array.isArray(s.Drives) ? (s.Drives as R[]) : []).map(link).filter((l): l is string => !!l);
        const drives = await mapLimit(driveLinks, 6, (l) => get(l).catch(() => null));
        drivesListed += driveLinks.length;
        drivesMissed += drives.filter((d) => !d).length;
        drives.filter((d): d is R => !!d).forEach((d) => inv.drives.push(normalizeDrive(d)));
        // RAID volumes (logical drives) of this controller; not every BMC lists them
        const volumesLink = link(s.Volumes);
        if (volumesLink) {
          const controllerName = (inline[0] && (typeof inline[0].Name === 'string' ? inline[0].Name : null)) ?? (typeof s.Name === 'string' ? s.Name : null);
          const vols = await members(get, volumesLink).catch(() => [] as R[]);
          vols.forEach((v) => inv.volumes.push(normalizeVolume(v, controllerName)));
        }
      }

      // Some BMCs (Supermicro, some AMI) list no disks under Storage but under the chassis or SimpleStorage
      if (!inv.drives.length) {
        const seen = new Set<string>();
        const chassisCol = await get('/Chassis').catch(() => ({}) as R);
        for (const c of ((chassisCol.Members as R[]) ?? []).map(link).filter((l): l is string => !!l)) {
          const chassis = await get(c).catch(() => null);
          if (!chassis) continue;
          const linked = ((chassis.Links as R | undefined)?.Drives as R[] | undefined)?.map(link).filter((l): l is string => !!l) ?? [];
          const fromCollection = link(chassis.Drives) ? (await members(get, link(chassis.Drives)!).catch(() => [] as R[])) : [];
          const fromLinks = await mapLimit(linked.filter((l) => !seen.has(l)), 6, (l) => get(l).catch(() => null));
          for (const d of [...fromCollection, ...fromLinks]) {
            if (!d) continue;
            const id = String(d['@odata.id'] ?? d.SerialNumber ?? d.Id ?? '');
            if (id && seen.has(id)) continue;
            seen.add(id);
            inv.drives.push(normalizeDrive(d));
          }
        }
        if (!inv.drives.length) {
          for (const ss of await members(get, `${systemPath}/SimpleStorage`).catch(() => [] as R[])) {
            for (const [k, dev] of ((ss.Devices as R[]) ?? []).entries()) {
              if (/absent/i.test(String((dev.Status as R | undefined)?.State ?? ''))) continue;
              inv.drives.push(normalizeDrive({ ...dev, Id: `${String(ss.Id ?? 'disk')}-${k}` }));
            }
          }
        }
        // HPE iLO 4/5: Smart Array drives live under SmartStorage, and /Storage may answer "not ready" for them
        if (!inv.drives.length) await this.hpeSmartStorage(get, systemPath, inv);
      }
      if (!inv.drives.length && !inv.controllers.length && standardError) throw standardError;
      // The controller listed drives the BMC then did not serve (slow BMC, busy night): keep what was read, but
      // mark the section so the history diff does not report the missing ones as removed and back the next time.
      if (drivesMissed > 0) throw new Error(`${drivesMissed} of ${drivesListed} drives not read (the BMC did not answer for them)`);
    });

    await section('pcie', async () => {
      inv.pcieDevices = await this.pcieDevices(get, system, systemPath);
      // GPUs the BMC shows only as PCIe devices (AMI MegaRAC, Supermicro, DGX)
      const seen = new Set((inv.gpus ?? []).map((g) => g.serialNumber ?? g.id));
      for (const d of inv.pcieDevices.filter(isGpuDevice)) {
        if (seen.has(d.serialNumber ?? d.id)) continue;
        (inv.gpus ??= []).push(gpuFromPcie(d));
      }
    });

    await section('board', async () => {
      const chassisCol = await get('/Chassis');
      const chassisLinks = ((chassisCol.Members as R[]) ?? []).map(link).filter((l): l is string => !!l);
      // Prefer a dedicated baseboard entry when the BMC lists one, else the main chassis
      const preferred = chassisLinks.find((l) => /baseboard|motherboard|mainboard/i.test(l)) ?? chassisLinks[0];
      const chassis = preferred ? await get(preferred) : {};
      let manager: R = {};
      try {
        const managers = await get('/Managers');
        const m = link(((managers.Members as R[]) ?? [])[0]);
        if (m) manager = await get(m);
      } catch {
        // BMC firmware stays unknown
      }
      inv.board = normalizeBoard(chassis, manager);
    });

    await section('network', async () => {
      const col = link(system.EthernetInterfaces) ?? `${systemPath}/EthernetInterfaces`;
      inv.network = (await members(get, col)).map(normalizeNic);
    });

    await section('power', async () => {
      const chassis = await get('/Chassis');
      const chassisPath = link(((chassis.Members as R[]) ?? [])[0]) ?? '/Chassis/1';
      try {
        const power = await get(`${chassisPath}/Power`);
        inv.powerSupplies = ((power.PowerSupplies as R[]) ?? []).map(normalizePowerSupply);
      } catch {
        // Newer BMCs: PowerSubsystem/PowerSupplies collection
        inv.powerSupplies = (await members(get, `${chassisPath}/PowerSubsystem/PowerSupplies`)).map(normalizePowerSupply);
      }
    });

    await section('firmware', async () => {
      inv.firmware = (await members(get, '/UpdateService/FirmwareInventory'))
        .map(normalizeFirmware)
        .filter((f): f is NonNullable<typeof f> => !!f)
        .sort((a, b) => a.name.localeCompare(b.name));
    });

    if (Object.keys(errors).length) {
      const byReason = new Map<string, string[]>();
      for (const [name, message] of Object.entries(errors)) byReason.set(message, [...(byReason.get(message) ?? []), name]);
      this.logger.warn(`Inventory ${asset.hostname ?? assetId}: ${[...byReason].map(([m, names]) => `${names.join(', ')} not read: ${m}`).join(' | ')}`);
    }

    if (!inv.system && Object.keys(errors).length >= 8) {
      throw new BadRequestException(`Could not read the BMC: ${errors.system ?? Object.values(errors)[0]}`);
    }

    const previous = await this.prisma.hardwareInventory.findUnique({ where: { assetId }, select: { data: true, errors: true } });
    const row = await this.prisma.hardwareInventory.upsert({
      where: { assetId },
      create: { assetId, data: inv as unknown as Prisma.InputJsonValue, errors },
      update: { data: inv as unknown as Prisma.InputJsonValue, errors, collectedAt: new Date() },
    });
    await this.recordHistory(assetId, previous, inv, errors, orgId, asset.hostname ?? asset.ipmiAddress ?? assetId).catch((e) => this.logger.warn(`Inventory history for ${assetId} not saved: ${e instanceof Error ? e.message : e}`));
    // A disk that started failing or wearing out since the last read
    await this.alerts
      .diskRisks(orgId, assetId, asset.hostname ?? asset.ipmiAddress ?? assetId, previous?.data as Partial<HwInventory> | undefined, inv)
      .catch((e) => this.logger.warn(`Disk warning for ${assetId} failed: ${e instanceof Error ? e.message : e}`));

    // Fill in identity fields the user left empty; never overwrite what they typed
    const s = inv.system;
    if (s) {
      const patch: Prisma.AssetUpdateInput = {};
      if (!asset.serialNumber && s.serialNumber) patch.serialNumber = s.serialNumber;
      if (!asset.vendor && s.manufacturer) patch.vendor = s.manufacturer;
      if (!asset.model && s.model) patch.model = s.model;
      if (s.biosVersion) patch.biosVersion = s.biosVersion;
      const tag = s.assetTag ?? inv.board?.assetTag;
      if (!asset.assetTag && tag && !/^(none|n\/a|unknown|default string|to be filled)/i.test(tag)) patch.assetTag = tag;
      if (Object.keys(patch).length) await this.prisma.asset.update({ where: { id: assetId }, data: patch });
    }

    return { ...inv, collectedAt: row.collectedAt, errors };
  }
}
