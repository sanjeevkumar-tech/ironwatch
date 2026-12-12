/**
 * Turns vendor Redfish resources (Dell iDRAC, HPE iLO, Supermicro, Lenovo, OpenBMC) into one
 * inventory shape. Pure functions: no I/O, easy to test with captured BMC responses.
 */

type R = Record<string, unknown>;

export interface HwHealth {
  health: string | null; // OK | Warning | Critical
  state: string | null; // Enabled | Absent | Disabled ...
}

export interface HwSystem extends HwHealth {
  manufacturer: string | null;
  model: string | null;
  sku: string | null;
  serialNumber: string | null;
  uuid: string | null;
  assetTag: string | null;
  hostName: string | null;
  biosVersion: string | null;
  powerState: string | null;
  processorCount: number | null;
  processorModel: string | null;
  totalMemoryGiB: number | null;
}

export interface HwProcessor extends HwHealth {
  id: string;
  socket: string | null;
  manufacturer: string | null;
  model: string | null;
  cores: number | null;
  threads: number | null;
  maxSpeedMHz: number | null;
  /** e.g. "3rd Gen Xeon Scalable (Ice Lake)", derived from the model name */
  generation: string | null;
}

export interface HwMemory extends HwHealth {
  id: string;
  slot: string;
  populated: boolean;
  sizeGiB: number | null;
  type: string | null; // DDR4, DDR5
  moduleType: string | null; // RDIMM, LRDIMM
  speedMTs: number | null;
  manufacturer: string | null;
  partNumber: string | null;
  serialNumber: string | null;
  rankCount: number | null;
  ecc: string | null;
}

export interface HwDrive extends HwHealth {
  id: string;
  name: string | null;
  model: string | null;
  manufacturer: string | null;
  capacityGB: number | null;
  mediaType: string | null; // HDD | SSD
  protocol: string | null; // SATA | SAS | NVMe
  serialNumber: string | null;
  firmware: string | null;
  lifeLeftPercent: number | null;
  /** The drive (its SMART data) predicts it will fail */
  failurePredicted?: boolean | null;
}

export interface HwController extends HwHealth {
  id: string;
  name: string | null;
  model: string | null;
  firmware: string | null;
}

export interface HwNic extends HwHealth {
  id: string;
  name: string | null;
  mac: string | null;
  speedMbps: number | null;
  linkStatus: string | null;
  ipv4: string[];
  /** VLAN ids the BMC reports for this port (often none: VLANs usually live in the OS) */
  vlanIds: number[];
}

export interface HwVolume extends HwHealth {
  id: string;
  name: string | null;
  raidType: string | null; // RAID0, RAID1, RAID5, ...
  capacityGB: number | null;
  driveIds: string[];
  controller: string | null;
}

/** A PCIe add-in or onboard device as the BMC lists it (GPUs, NICs, RAID and NVMe controllers, bridges). */
export interface HwPcieDevice extends HwHealth {
  id: string;
  name: string | null;
  manufacturer: string | null;
  model: string | null;
  /** PCI vendor and device ids, upper-case hex ("10DE", "20B0"), when the BMC gives them */
  vendorId: string | null;
  deviceId: string | null;
  /** Class of the device's first function: DisplayController, NetworkController, MassStorageController, Bridge, ... */
  deviceClass: string | null;
  slot: string | null;
  firmware: string | null;
  serialNumber: string | null;
  partNumber: string | null;
}

export interface HwGpu extends HwHealth {
  id: string;
  name: string | null;
  manufacturer: string | null;
  model: string | null;
  /** Memory on the card; measured by the BMC when it says so, else the nominal size of that model */
  memoryGiB: number | null;
  firmware: string | null;
  serialNumber: string | null;
  partNumber: string | null;
  slot: string | null;
  /** Where the BMC listed it: the Processors collection (Dell, HPE, Lenovo) or the PCIe device list (AMI, Supermicro) */
  source: 'processor' | 'pcie';
}

/** Motherboard / chassis identity (the BMC's view of the board). */
export interface HwBoard {
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  partNumber: string | null;
  assetTag: string | null;
  bmcFirmware: string | null;
  bmcModel: string | null;
}

export interface HwPowerSupply extends HwHealth {
  name: string | null;
  model: string | null;
  manufacturer: string | null;
  capacityW: number | null;
  serialNumber: string | null;
  firmware: string | null;
}

/** Installed is what runs now. Dell iDRACs also list the previous and the available version of each component under the same Name. */
export type HwFirmwareState = 'installed' | 'previous' | 'available';

export interface HwFirmware {
  /** Redfish member Id (Dell: Installed-…, Previous-…, Available-…); inventories stored before 2026-11 have none */
  id?: string | null;
  name: string;
  version: string | null;
  updateable: boolean | null;
  /** Missing in older stored inventories, which means installed */
  state?: HwFirmwareState;
}

export function firmwareState(id: string | null): HwFirmwareState {
  if (id && /^previous-/i.test(id)) return 'previous';
  if (id && /^available-/i.test(id)) return 'available';
  return 'installed';
}

export interface HwInventory {
  system: HwSystem | null;
  processors: HwProcessor[];
  memory: HwMemory[];
  memorySummary: string | null; // "12 × 32 GB DDR4-2933 RDIMM"
  controllers: HwController[];
  drives: HwDrive[];
  volumes: HwVolume[];
  board: HwBoard | null;
  network: HwNic[];
  powerSupplies: HwPowerSupply[];
  firmware: HwFirmware[];
  /** Older stored inventories (before GPUs were read) lack these two */
  gpus?: HwGpu[];
  pcieDevices?: HwPcieDevice[];
}

export const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && !Number.isNaN(Number(v)) ? Number(v) : null);
const obj = (v: unknown): R => (v && typeof v === 'object' ? (v as R) : {});
const round1 = (n: number) => Math.round(n * 10) / 10;

function health(r: R): HwHealth {
  const s = obj(r.Status);
  const h = str(s.HealthRollup) ?? str(s.Health);
  // ASRockRack writes Health "N/A" on an empty PSU bay: that is no health, not a fault
  return { health: h && /^n\/?a$/i.test(h) ? null : h, state: str(s.State) };
}

export function normalizeSystem(r: R): HwSystem {
  const ps = obj(r.ProcessorSummary);
  const ms = obj(r.MemorySummary);
  return {
    ...health(r),
    manufacturer: str(r.Manufacturer),
    model: str(r.Model),
    sku: str(r.SKU),
    serialNumber: str(r.SerialNumber),
    uuid: str(r.UUID),
    assetTag: str(r.AssetTag),
    hostName: str(r.HostName),
    biosVersion: str(r.BiosVersion),
    powerState: str(r.PowerState),
    processorCount: num(ps.Count),
    processorModel: str(ps.Model),
    totalMemoryGiB: num(ms.TotalSystemMemoryGiB),
  };
}

export function normalizeProcessor(r: R): HwProcessor {
  return {
    ...health(r),
    id: str(r.Id) ?? str(r.Name) ?? 'CPU',
    socket: str(r.Socket) ?? str(r.Name),
    manufacturer: str(r.Manufacturer),
    model: str(r.Model),
    cores: num(r.TotalCores),
    threads: num(r.TotalThreads),
    maxSpeedMHz: num(r.MaxSpeedMHz) ?? num(r.OperatingSpeedMHz),
    generation: cpuGeneration(str(r.Model), str(r.Manufacturer)),
  };
}

/** Sizes memory modules are sold in (GiB), including the DDR5 non-binary ones. */
const DIMM_SIZES_GIB = [0.5, 1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 512];

/**
 * DIMM size in GiB. Some BMCs (e.g. iDRAC7) report capacity in decimal-ish units, so a 16 GB module
 * arrives as ~15,600 MiB; a value within 7% of a standard module size is that size.
 */
export function dimmGiB(capacityMiB: number): number {
  const raw = capacityMiB / 1024;
  const nearest = DIMM_SIZES_GIB.reduce((best, s) => (Math.abs(s - raw) < Math.abs(best - raw) ? s : best));
  return Math.abs(nearest - raw) / nearest <= 0.07 ? nearest : round1(raw);
}

/** Module type from the part number when the BMC leaves BaseModuleType out (Samsung M393 = RDIMM, ...). */
function moduleTypeFromPart(part: string | null): string | null {
  if (!part) return null;
  const p = part.trim().toUpperCase();
  if (/^M39[23]/.test(p) || /^HM[TA]\w{4}R/.test(p) || /^MT\d+[KJ]SF.*R/.test(p)) return 'RDIMM';
  if (/^M386/.test(p) || /^HM[TA]\w{4}L/.test(p)) return 'LRDIMM';
  if (/^M391/.test(p)) return 'UDIMM (ECC)';
  if (/^M378/.test(p)) return 'UDIMM';
  return null;
}

export function normalizeMemory(r: R): HwMemory {
  const loc = obj(r.MemoryLocation);
  const capacityMiB = num(r.CapacityMiB) ?? (num(r.SizeMB) ?? null);
  const locText =
    loc.Socket !== undefined || loc.Slot !== undefined
      ? `CPU ${loc.Socket ?? '?'} · Slot ${loc.Slot ?? '?'}`
      : null;
  const h = health(r);
  const populated = h.state !== 'Absent' && (capacityMiB ?? 0) > 0;
  const allowed = Array.isArray(r.AllowedSpeedsMHz) ? num(r.AllowedSpeedsMHz[0]) : null;
  return {
    ...h,
    id: str(r.Id) ?? str(r.Name) ?? 'DIMM',
    slot: str(r.DeviceLocator) ?? locText ?? str(r.Name) ?? str(r.Id) ?? 'DIMM',
    populated,
    sizeGiB: capacityMiB ? dimmGiB(capacityMiB) : null,
    type: str(r.MemoryDeviceType),
    moduleType: str(r.BaseModuleType) ?? moduleTypeFromPart(str(r.PartNumber)),
    speedMTs: num(r.OperatingSpeedMhz) ?? num(r.OperatingSpeedMHz) ?? allowed,
    manufacturer: str(r.Manufacturer),
    partNumber: str(r.PartNumber),
    serialNumber: str(r.SerialNumber),
    rankCount: num(r.RankCount),
    ecc: str(r.ErrorCorrection),
  };
}

/** "12 × 32 GB DDR4-2933 RDIMM + 4 × 64 GB DDR4-2933 LRDIMM" */
export function summarizeMemory(dimms: HwMemory[]): string | null {
  const groups = new Map<string, number>();
  for (const d of dimms.filter((m) => m.populated)) {
    const label = [
      d.sizeGiB !== null ? `${d.sizeGiB} GB` : '? GB',
      d.type && d.speedMTs ? `${d.type}-${d.speedMTs}` : d.type ?? (d.speedMTs ? `${d.speedMTs} MT/s` : null),
      d.moduleType,
    ]
      .filter(Boolean)
      .join(' ');
    groups.set(label, (groups.get(label) ?? 0) + 1);
  }
  if (groups.size === 0) return null;
  return [...groups.entries()].sort((a, b) => b[1] - a[1]).map(([label, n]) => `${n} × ${label}`).join(' + ');
}

export function normalizeController(r: R, fallbackId: string): HwController {
  return { ...health(r), id: str(r.MemberId) ?? str(r.Id) ?? fallbackId, name: str(r.Name), model: str(r.Model), firmware: str(r.FirmwareVersion) };
}

export function normalizeDrive(r: R): HwDrive {
  const bytes = num(r.CapacityBytes);
  return {
    ...health(r),
    id: str(r.Id) ?? str(r.Name) ?? 'Drive',
    name: str(r.Name),
    model: str(r.Model),
    manufacturer: str(r.Manufacturer),
    capacityGB: bytes ? Math.round(bytes / 1e9) : null,
    mediaType: str(r.MediaType),
    protocol: str(r.Protocol),
    serialNumber: str(r.SerialNumber),
    firmware: str(r.Revision) ?? str(r.FirmwareVersion),
    lifeLeftPercent: num(r.PredictedMediaLifeLeftPercent),
    failurePredicted: typeof r.FailurePredicted === 'boolean' ? r.FailurePredicted : null,
  };
}

/** HPE SmartStorage physical drive (iLO 4/5: /Systems/1/SmartStorage/ArrayControllers/N/DiskDrives/M). */
export function normalizeHpeDrive(r: R): HwDrive {
  const used = num(r.SSDEnduranceUtilizationPercentage);
  return {
    ...health(r),
    id: str(r.Location) ?? str(r.Id) ?? 'Drive',
    name: str(r.Location) ? `Bay ${str(r.Location)}` : str(r.Name),
    model: str(r.Model),
    manufacturer: null,
    capacityGB: num(r.CapacityGB),
    mediaType: str(r.MediaType),
    protocol: str(r.InterfaceType),
    serialNumber: str(r.SerialNumber),
    firmware: str(obj(obj(r.FirmwareVersion).Current).VersionString),
    lifeLeftPercent: used !== null ? Math.max(0, 100 - used) : null,
    failurePredicted: null,
  };
}

/** HPE SmartStorage logical drive (RAID set) of one array controller. */
export function normalizeHpeLogicalDrive(r: R, controller: string | null): HwVolume {
  const mib = num(r.CapacityMiB);
  const raid = str(r.Raid);
  return {
    ...health(r),
    id: `LD${str(r.Id) ?? ''}`,
    name: str(r.LogicalDriveName) ?? `Logical drive ${str(r.Id) ?? ''}`.trim(),
    raidType: raid ? (/^raid/i.test(raid) ? raid.toUpperCase() : `RAID${raid}`) : null,
    capacityGB: mib ? Math.round((mib * 1024 * 1024) / 1e9) : null,
    driveIds: [], // filled from the controller's DataDrives links by the collector
    controller,
  };
}

export function normalizeNic(r: R): HwNic {
  const ipv4 = (Array.isArray(r.IPv4Addresses) ? r.IPv4Addresses : [])
    .map((a) => str(obj(a).Address))
    .filter((a): a is string => !!a && a !== '0.0.0.0');
  return {
    ...health(r),
    id: str(r.Id) ?? str(r.Name) ?? 'NIC',
    name: str(r.Name) ?? str(r.Description),
    mac: str(r.MACAddress) ?? str(r.PermanentMACAddress),
    speedMbps: num(r.SpeedMbps),
    linkStatus: str(r.LinkStatus),
    ipv4,
    vlanIds: (() => {
      const v = obj(r.VLAN);
      const id = num(v.VLANId);
      return v.VLANEnable !== false && id !== null && id > 0 ? [id] : [];
    })(),
  };
}

/** Dell names the wattage only in the model ("PWR SPLY,750W,RDNT,DELTA") */
export const wattsFromModel = (model: string | null): number | null => {
  const m = model?.match(/(\d{3,4})\s*W\b/i);
  return m ? Number(m[1]) : null;
};

export function normalizePowerSupply(r: R): HwPowerSupply {
  const model = str(r.Model);
  return {
    ...health(r),
    name: str(r.Name) ?? str(r.MemberId),
    model,
    manufacturer: str(r.Manufacturer),
    // ASRockRack writes "0W" into an empty bay: no capacity
    capacityW: num(r.PowerCapacityWatts) || num(obj(r.InputRanges).OutputWattage) || wattsFromModel(model),
    serialNumber: str(r.SerialNumber),
    firmware: str(r.FirmwareVersion),
  };
}

export function normalizeFirmware(r: R): HwFirmware | null {
  const id = str(r.Id);
  const name = str(r.Name) ?? id;
  if (!name) return null;
  return { id, name, version: str(r.Version), updateable: typeof r.Updateable === 'boolean' ? r.Updateable : null, state: firmwareState(id) };
}

const raidFromVolumeType = (t: string | null) =>
  t === 'Mirrored' ? 'RAID1' : t === 'StripedWithParity' ? 'RAID5' : t === 'NonRedundant' ? 'RAID0' : t === 'SpannedMirrors' ? 'RAID10' : t;

export function normalizeVolume(r: R, controller: string | null): HwVolume {
  const bytes = num(r.CapacityBytes);
  const links = obj(r.Links);
  const drives = Array.isArray(links.Drives) ? (links.Drives as unknown[]) : [];
  return {
    ...health(r),
    id: str(r.Id) ?? str(r.Name) ?? 'Volume',
    name: str(r.Name) ?? str(r.DisplayName),
    raidType: str(r.RAIDType) ?? raidFromVolumeType(str(r.VolumeType)),
    capacityGB: bytes ? Math.round(bytes / 1e9) : null,
    driveIds: drives
      .map((d) => str(obj(d)['@odata.id'])?.split('/').filter(Boolean).pop() ?? null)
      .filter((d): d is string => !!d),
    controller,
  };
}

// ── GPUs and PCIe devices ────────────────────────────────────────────────────

/** PCI vendor ids the BMC shows as bare numbers (AMI, HPE), to a name. */
const PCI_VENDORS: Record<string, string> = {
  '10DE': 'NVIDIA', '1002': 'AMD', '1022': 'AMD', '8086': 'Intel', '14E4': 'Broadcom', '1000': 'Broadcom / LSI', '15B3': 'NVIDIA Mellanox',
  '144D': 'Samsung', '1E0F': 'KIOXIA', '1179': 'Toshiba', '1C5C': 'SK hynix', '1344': 'Micron', '1B4B': 'Marvell', '1077': 'Marvell QLogic',
  '1A03': 'ASPEED', '102B': 'Matrox', '10EC': 'Realtek', '1924': 'Solarflare', '1137': 'Cisco', '19E5': 'Huawei', '1D0F': 'Amazon', '104C': 'Texas Instruments',
};

/** NVIDIA data-center and workstation GPUs by PCI device id: model and nominal memory. */
const NVIDIA_GPUS: Record<string, { model: string; memoryGiB: number }> = {
  '20B0': { model: 'A100-SXM4-40GB', memoryGiB: 40 }, '20B2': { model: 'A100-SXM4-80GB', memoryGiB: 80 }, '20B5': { model: 'A100 PCIe 80GB', memoryGiB: 80 },
  '20F1': { model: 'A100 PCIe 40GB', memoryGiB: 40 }, '20B7': { model: 'A30', memoryGiB: 24 }, '2235': { model: 'A40', memoryGiB: 48 }, '2236': { model: 'A10', memoryGiB: 24 },
  '2237': { model: 'A10G', memoryGiB: 24 }, '27B8': { model: 'L4', memoryGiB: 24 }, '26B9': { model: 'L40S', memoryGiB: 48 }, '26B5': { model: 'L40', memoryGiB: 48 },
  '2330': { model: 'H100 SXM5 80GB', memoryGiB: 80 }, '2331': { model: 'H100 PCIe 80GB', memoryGiB: 80 }, '2321': { model: 'H100 NVL', memoryGiB: 94 },
  '2322': { model: 'H800 PCIe', memoryGiB: 80 }, '2335': { model: 'H200 SXM', memoryGiB: 141 }, '1DB4': { model: 'V100 PCIe 16GB', memoryGiB: 16 },
  '1DB5': { model: 'V100 SXM2 16GB', memoryGiB: 16 }, '1DB6': { model: 'V100 PCIe 32GB', memoryGiB: 32 }, '1DF6': { model: 'V100S PCIe 32GB', memoryGiB: 32 },
  '1EB8': { model: 'T4', memoryGiB: 16 }, '2230': { model: 'RTX A6000', memoryGiB: 48 }, '2231': { model: 'RTX A5000', memoryGiB: 24 },
  '2204': { model: 'GeForce RTX 3090', memoryGiB: 24 }, '2684': { model: 'GeForce RTX 4090', memoryGiB: 24 },
  '2329': { model: 'H20', memoryGiB: 96 }, '233B': { model: 'H200 NVL', memoryGiB: 141 }, '26BA': { model: 'L20', memoryGiB: 48 },
  '26B1': { model: 'RTX 6000 Ada Generation', memoryGiB: 48 }, '2BB1': { model: 'RTX PRO 6000 Blackwell Workstation Edition', memoryGiB: 96 },
  '2BB4': { model: 'RTX PRO 6000 Blackwell Max-Q Workstation Edition', memoryGiB: 96 },
  '2BB5': { model: 'RTX PRO 6000 Blackwell Server Edition', memoryGiB: 96 },
};

/** "0x10DE", "10DE", "4139" (decimal, HPE) or "10DE27B8" (vendor+device, AMI) → "10DE". */
export function pciId(v: unknown, part: 'vendor' | 'device' = 'vendor'): string | null {
  const s = str(v);
  if (!s) return null;
  const t = s.trim();
  if (/^0x[0-9a-f]{1,4}$/i.test(t)) return t.slice(2).toUpperCase().padStart(4, '0');
  if (/^[0-9a-f]{8}$/i.test(t)) return (part === 'vendor' ? t.slice(0, 4) : t.slice(4)).toUpperCase();
  if (/^[0-9a-f]{4}$/i.test(t) && /[a-f]/i.test(t)) return t.toUpperCase();
  if (/^\d{1,5}$/.test(t)) return Number(t).toString(16).toUpperCase().padStart(4, '0');
  if (/^[0-9a-f]{4}$/i.test(t)) return t.toUpperCase();
  return null;
}

const CODE_NAME = /^(PCIeDevice_)?[0-9A-F]{2}_[0-9A-F]{2}_[0-9A-F]{2}$/i;
/** AMI MegaRAC on ASRock Rack boards names a card by its slot: "PCIE1", "PCIE4" is where it sits, not what it is */
const SLOT_NAME = /^(PCIE|SLOT)\s*\d+$/i;
/** AMI MegaRAC descriptions are codes, not names: "10DE NIC Slot 2", "1022 UNCL Onboard" */
const AMI_DESC = /^[0-9A-F]{4}\s*[A-Z-]+\s*(Slot\s*\d+|Onboard)$/i;
/** NVIDIA devices that are not GPUs: the NVSwitch fabric chips of V100, A100 and H100 systems */
const NVIDIA_NOT_GPU = new Set(['1AC2', '1AF1', '22A3']);
/** Gigabyte and Supermicro write these where they have no name: that is no name */
const NO_NAME = /^(not available|n\/a|na|unknown|none|-+|unspecified|to be filled by o\.e\.m\.)$/i;
const named = (v: unknown): string | null => {
  const s = str(v);
  return s && !NO_NAME.test(s) ? s : null;
};
/** Vendor id from the Manufacturer text when the BMC gives names (pci.ids) but no function: "NVIDIA Corporation" → 10DE */
export function vendorIdFromName(man: string | null): string | null {
  if (!man) return null;
  if (/mellanox/i.test(man)) return '15B3';
  if (/nvidia/i.test(man)) return '10DE';
  if (/aspeed/i.test(man)) return '1A03';
  if (/matrox/i.test(man)) return '102B';
  if (/advanced micro devices|\bamd\b|\bati\b/i.test(man)) return '1002';
  if (/intel/i.test(man)) return '8086';
  if (/broadcom/i.test(man)) return '14E4';
  if (/samsung/i.test(man)) return '144D';
  return null;
}

/** One PCIe device, with its first function (for the class and ids) when the collector fetched it. */
export function normalizePcieDevice(r: R, fn: R | null): HwPcieDevice {
  const man = named(r.Manufacturer);
  const manIsCode = !!man && /^[0-9a-f]{8}$/i.test(man);
  const vendorId = pciId(fn?.VendorId) ?? (manIsCode ? pciId(man, 'vendor') : vendorIdFromName(man));
  const deviceId = pciId(fn?.DeviceId, 'device') ?? (manIsCode ? pciId(man, 'device') : null);
  const id = str(r.Id) ?? str(r.Name) ?? 'pcie';
  const rawName = named(r.Name);
  const desc = named(r.Description);
  const slotName = rawName && SLOT_NAME.test(rawName) ? rawName : null;
  const name = rawName && !slotName && !CODE_NAME.test(rawName) && rawName !== id ? rawName : desc && !AMI_DESC.test(desc) ? desc : null;
  const known = vendorId === '10DE' && deviceId ? NVIDIA_GPUS[deviceId] : undefined;
  const slotObj = obj(obj(obj(r.Slot).Location).PartLocation);
  const descSlot = desc?.match(/Slot\s*(\d+)$/i);
  return {
    ...health(r),
    id,
    name: name ?? known?.model ?? slotName,
    manufacturer: man && !manIsCode ? man : vendorId ? (PCI_VENDORS[vendorId] ?? null) : null,
    model: named(r.Model) ?? known?.model ?? null,
    vendorId,
    deviceId,
    deviceClass: str(fn?.DeviceClass) ?? (str(r.DeviceType) === 'GPU' ? 'DisplayController' : null),
    slot: str(slotObj.ServiceLabel) ?? slotName ?? (descSlot ? `Slot ${descSlot[1]}` : desc && /Onboard$/i.test(desc) ? 'Onboard' : null),
    firmware: str(r.FirmwareVersion),
    serialNumber: str(r.SerialNumber),
    partNumber: str(r.PartNumber),
  };
}

/** A GPU, not the board's own VGA chip (ASPEED, Matrox) and not a bridge or NIC that shares the vendor. */
export function isGpuDevice(d: HwPcieDevice): boolean {
  const cls = (d.deviceClass ?? '').toLowerCase();
  const text = [d.name, d.model, d.manufacturer].filter(Boolean).join(' ').toLowerCase();
  if (/bridge|network|serialbus|massstorage|memorycontroller|usb|smbus|audio|input|docking|encryption/.test(cls)) return false;
  if (/aspeed|matrox|embedded video|nvswitch/.test(text) || d.vendorId === '1A03' || d.vendorId === '102B') return false;
  if (d.vendorId === '10DE') return !(d.deviceId && NVIDIA_NOT_GPU.has(d.deviceId));
  if (/displaycontroller|processingaccelerator|coprocessor|3d/.test(cls)) return true;
  return /\b(gpu|tesla|instinct|radeon pro|arc a\d|data center gpu)\b/.test(text);
}

export function gpuFromPcie(d: HwPcieDevice): HwGpu {
  const known = d.vendorId === '10DE' && d.deviceId ? NVIDIA_GPUS[d.deviceId] : undefined;
  // Gigabyte G-series: "NVIDIA Corporation" and nothing else, so the row at least says what it is
  const unnamed = d.manufacturer ? `${d.manufacturer.replace(/\s+corporation$/i, '')} GPU (model not reported by the BMC)` : 'GPU (model not reported by the BMC)';
  return {
    health: d.health,
    state: d.state,
    id: d.id,
    name: d.name ?? known?.model ?? d.model ?? unnamed,
    manufacturer: d.manufacturer,
    // a slot label ("PCIE1") is not a model: leave the model empty rather than repeat the slot
    model: known?.model ?? d.model ?? (d.name && !SLOT_NAME.test(d.name) ? d.name : null),
    memoryGiB: known?.memoryGiB ?? null,
    firmware: d.firmware,
    serialNumber: d.serialNumber,
    partNumber: d.partNumber,
    slot: d.slot,
    source: 'pcie',
  };
}

export const isGpuProcessor = (r: R) => /^(GPU|Accelerator|FPGA|DSP)$/i.test(str(r.ProcessorType) ?? '');

/** A GPU listed in the Processors collection (ProcessorType "GPU" or "Accelerator": Dell, HPE, Lenovo). */
export function normalizeGpuProcessor(r: R): HwGpu {
  const mem = num(obj(r.MemorySummary).TotalMemorySizeMiB);
  const location = obj(obj(r.Location).PartLocation);
  return {
    ...health(r),
    id: str(r.Id) ?? str(r.Name) ?? 'GPU',
    name: str(r.Name),
    manufacturer: str(r.Manufacturer),
    model: str(r.Model),
    memoryGiB: mem ? Math.round(mem / 1024) : null,
    firmware: str(r.FirmwareVersion),
    serialNumber: str(r.SerialNumber),
    partNumber: str(r.PartNumber),
    slot: str(location.ServiceLabel) ?? str(r.Socket),
    source: 'processor',
  };
}

export function normalizeBoard(chassis: R, manager: R): HwBoard {
  return {
    manufacturer: str(chassis.Manufacturer),
    model: str(chassis.Model),
    serialNumber: str(chassis.SerialNumber),
    partNumber: str(chassis.PartNumber),
    assetTag: str(chassis.AssetTag),
    bmcFirmware: str(manager.FirmwareVersion),
    bmcModel: str(manager.Model),
  };
}

const ordinal = (n: number) => `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`;

/** CPU family / generation from the model string (Intel Xeon, AMD EPYC, Arm); null when unknown. */
export function cpuGeneration(model: string | null, manufacturer: string | null = null): string | null {
  if (!model) return null;
  const m = model.replace(/\((R|TM)\)|®|™/gi, ' ').replace(/\s+/g, ' ');

  const epyc = m.match(/EPYC\s*(\d)(\d)(\d)(\d)/i);
  if (epyc) {
    const gen = Number(epyc[4]);
    const names: Record<number, string> = { 1: 'Naples', 2: 'Rome', 3: 'Milan', 4: epyc[1] === '8' ? 'Siena' : 'Genoa', 5: 'Turin' };
    return `${ordinal(gen)} Gen AMD EPYC${names[gen] ? ` (${names[gen]})` : ''}`;
  }
  const xeon6 = m.match(/Xeon\s*6\d{3}([PE])/i);
  if (xeon6) return xeon6[1].toUpperCase() === 'E' ? 'Xeon 6 (Sierra Forest)' : 'Xeon 6 (Granite Rapids)';

  const scalable = m.match(/Xeon\s*(?:Platinum|Gold|Silver|Bronze)\s*(\d)(\d)\d{2}/i);
  if (scalable) {
    const gen = Number(scalable[2]);
    const names: Record<number, string> = { 1: 'Skylake', 2: 'Cascade Lake', 3: 'Ice Lake', 4: 'Sapphire Rapids', 5: 'Emerald Rapids' };
    return names[gen] ? `${ordinal(gen)} Gen Xeon Scalable (${names[gen]})` : 'Xeon Scalable';
  }
  const e5 = m.match(/Xeon\s*(?:CPU\s*)?E([57])-\d{4}\w?\s*v(\d)/i);
  if (e5) {
    const names: Record<string, string> = { '2': 'Ivy Bridge', '3': 'Haswell', '4': 'Broadwell' };
    return `Xeon E${e5[1]} v${e5[2]}${names[e5[2]] ? ` (${names[e5[2]]})` : ''}`;
  }
  if (/Xeon\s*(?:CPU\s*)?E-2\d{3}/i.test(m)) return 'Xeon E-2000';
  if (/Grace/i.test(m)) return 'NVIDIA Grace (Arm)';
  if (/Ampere|Altra/i.test(m) || /Ampere/i.test(manufacturer ?? '')) return 'Ampere Altra (Arm)';
  return null;
}

export function emptyInventory(): HwInventory {
  return { system: null, processors: [], memory: [], memorySummary: null, controllers: [], drives: [], volumes: [], board: null, network: [], powerSupplies: [], firmware: [], gpus: [], pcieDevices: [] };
}
