import { dimmGiB, gpuFromPcie, isGpuDevice, isGpuProcessor, normalizeDrive, normalizeGpuProcessor, normalizeHpeDrive, normalizeHpeLogicalDrive, normalizeMemory, normalizeNic, normalizePcieDevice, normalizePowerSupply, normalizeSystem, pciId, summarizeMemory, vendorIdFromName, wattsFromModel } from './inventory.normalizer';

describe('inventory normalizer', () => {
  it('reads an HPE iLO DIMM and an empty iLO slot', () => {
    const dimm = normalizeMemory({
      Id: 'proc1dimm1',
      DeviceLocator: 'PROC 1 DIMM 1',
      MemoryLocation: { Socket: 1, Slot: 1 },
      CapacityMiB: 32768,
      MemoryDeviceType: 'DDR5',
      BaseModuleType: 'RDIMM',
      OperatingSpeedMhz: 4800,
      Manufacturer: 'Hynix',
      PartNumber: 'HMCG88AEBRA115N',
      SerialNumber: '80AD0123',
      RankCount: 2,
      ErrorCorrection: 'MultiBitECC',
      Status: { Health: 'OK', State: 'Enabled' },
    });
    expect(dimm).toMatchObject({
      slot: 'PROC 1 DIMM 1',
      populated: true,
      sizeGiB: 32,
      type: 'DDR5',
      moduleType: 'RDIMM',
      speedMTs: 4800,
      manufacturer: 'Hynix',
      partNumber: 'HMCG88AEBRA115N',
      health: 'OK',
    });

    const empty = normalizeMemory({ Id: 'proc1dimm2', DeviceLocator: 'PROC 1 DIMM 2', CapacityMiB: 0, Status: { State: 'Absent' } });
    expect(empty).toMatchObject({ populated: false, sizeGiB: null, state: 'Absent' });
  });

  it('reads a Dell iDRAC DIMM, using the slot location when there is no DeviceLocator', () => {
    const dimm = normalizeMemory({
      Id: 'DIMM.Socket.A1',
      MemoryLocation: { Socket: 1, Slot: 1 },
      CapacityMiB: 65536,
      MemoryDeviceType: 'DDR4',
      AllowedSpeedsMHz: [2933],
      Manufacturer: 'Samsung',
      Status: { Health: 'OK', State: 'Enabled' },
    });
    expect(dimm).toMatchObject({ slot: 'CPU 1 · Slot 1', sizeGiB: 64, type: 'DDR4', speedMTs: 2933 });
  });

  it('summarises installed memory by kind, largest group first', () => {
    const d = (size: number, type = 'DDR4', speed = 2933, mod = 'RDIMM') =>
      normalizeMemory({ Id: `${size}`, CapacityMiB: size * 1024, MemoryDeviceType: type, OperatingSpeedMhz: speed, BaseModuleType: mod, Status: { State: 'Enabled' } });
    const summary = summarizeMemory([d(32), d(32), d(32), d(64, 'DDR4', 2933, 'LRDIMM'), normalizeMemory({ Id: 'x', Status: { State: 'Absent' } })]);
    expect(summary).toBe('3 × 32 GB DDR4-2933 RDIMM + 1 × 64 GB DDR4-2933 LRDIMM');
    expect(summarizeMemory([])).toBeNull();
  });

  it('reads the system summary, a drive and a NIC', () => {
    expect(
      normalizeSystem({
        Manufacturer: 'HPE',
        Model: 'ProLiant DL380 Gen12',
        SerialNumber: 'CZ2D1234AB',
        BiosVersion: 'U58 v1.10',
        PowerState: 'On',
        ProcessorSummary: { Count: 2, Model: 'Intel(R) Xeon(R) 6530' },
        MemorySummary: { TotalSystemMemoryGiB: 512 },
        Status: { HealthRollup: 'OK', State: 'Enabled' },
      }),
    ).toMatchObject({ model: 'ProLiant DL380 Gen12', processorCount: 2, totalMemoryGiB: 512, health: 'OK' });

    expect(normalizeDrive({ Id: '0', Model: 'MZ7L3960HCJR', CapacityBytes: 960197124096, MediaType: 'SSD', Protocol: 'SATA', PredictedMediaLifeLeftPercent: 98 })).toMatchObject({
      capacityGB: 960,
      mediaType: 'SSD',
      lifeLeftPercent: 98,
    });

    expect(normalizeNic({ Id: 'NIC.1', MACAddress: 'b4:96:91:aa:bb:cc', SpeedMbps: 25000, LinkStatus: 'LinkUp', IPv4Addresses: [{ Address: '10.0.0.5' }, { Address: '0.0.0.0' }] })).toMatchObject({
      speedMbps: 25000,
      ipv4: ['10.0.0.5'],
    });
  });
});

describe('HPE Smart Array (iLO 4/5 SmartStorage)', () => {
  it('reads a physical drive and a RAID 5 logical drive as 10.12.14.36 reports them', () => {
    expect(
      normalizeHpeDrive({ Id: '7', Model: 'INTEL SSDSC2BB48', CapacityGB: 480, MediaType: 'SSD', InterfaceType: 'SATA', Location: '2I:0:8', SerialNumber: 'BTWH5060005E480BGN', FirmwareVersion: { Current: { VersionString: 'G2010150' } }, SSDEnduranceUtilizationPercentage: 93, Status: { Health: 'Critical', State: 'Enabled' } }),
    ).toMatchObject({ id: '2I:0:8', name: 'Bay 2I:0:8', capacityGB: 480, mediaType: 'SSD', protocol: 'SATA', firmware: 'G2010150', lifeLeftPercent: 7, health: 'Critical' });
    expect(normalizeHpeLogicalDrive({ Id: '1', Raid: '5', CapacityMiB: 915660, LogicalDriveName: 'LogicalDrive1', Status: { Health: 'Warning', State: 'Enabled' } }, 'HPE Smart Array P408i-a SR Gen10')).toMatchObject({
      id: 'LD1',
      name: 'LogicalDrive1',
      raidType: 'RAID5',
      capacityGB: 960,
      controller: 'HPE Smart Array P408i-a SR Gen10',
      health: 'Warning',
    });
  });
});

describe('power supplies', () => {
  it('reads a Dell PSU whose wattage is only in the model name', () => {
    // 10.12.14.11 (R730xd)
    const psu = normalizePowerSupply({ MemberId: '0', Name: 'PS1 Status', Model: 'PWR SPLY,750W,RDNT,DELTA', Manufacturer: 'Dell', SerialNumber: 'CN1797254K3MDJ', FirmwareVersion: '00.24.6D', Status: { Health: 'OK', State: 'Enabled' } });
    expect(psu).toMatchObject({ name: 'PS1 Status', capacityW: 750, manufacturer: 'Dell', health: 'OK', state: 'Enabled' });
    expect(wattsFromModel('PWR SPLY,1600W,RDNT,FLX')).toBe(1600);
    expect(wattsFromModel('HpeServerPowerSupply')).toBeNull();
    expect(normalizePowerSupply({ Name: 'PS1', PowerCapacityWatts: 1100, Model: 'PWR SPLY,1100W,RDNT,DELTA' }).capacityW).toBe(1100);
  });

  it('keeps a bay the BMC cannot sense as Absent without inventing a fault', () => {
    // Giga Computing R113-C10 (AMI MegaRAC 13.06.18): no model, no serial, State Absent
    const giga = normalizePowerSupply({ MemberId: '0', Name: 'PS1_Status', Status: { State: 'Absent' } });
    expect(giga).toMatchObject({ name: 'PS1_Status', model: null, capacityW: null, health: null, state: 'Absent' });
    // ASRockRack ROMED8-2T: empty strings, "0W", Health "N/A"
    const asrock = normalizePowerSupply({ MemberId: '0', Name: 'PSU1', Model: '', Manufacturer: '', SerialNumber: '', PowerCapacityWatts: '0W', Status: { Health: 'N/A', State: 'Absent' } });
    expect(asrock).toMatchObject({ name: 'PSU1', model: null, manufacturer: null, serialNumber: null, capacityW: null, health: null, state: 'Absent' });
  });
});

describe('GPUs and PCIe devices', () => {
  it('reads PCI ids in every spelling BMCs use', () => {
    expect(pciId('0x10DE')).toBe('10DE');
    expect(pciId('0X102B')).toBe('102B');
    expect(pciId('4139')).toBe('102B'); // HPE iLO: decimal
    expect(pciId('10DE20B0')).toBe('10DE'); // AMI: vendor+device in Manufacturer
    expect(pciId('10DE20B0', 'device')).toBe('20B0');
    expect(pciId('Broadcom')).toBeNull();
  });

  it('finds the A100s of a DGX (AMI MegaRAC codes, no PCIeFunctions) and leaves the NVSwitches out', () => {
    // As 10.12.14.69 lists them
    const a100 = normalizePcieDevice({ Id: '00_BD_00', Name: '00_BD_00', Manufacturer: '10DE20B0', Description: '10DE NIC Slot 2', DeviceType: 'Simulated', Status: { Health: 'OK', State: 'Enabled' } }, null);
    expect(a100).toMatchObject({ vendorId: '10DE', deviceId: '20B0', manufacturer: 'NVIDIA', model: 'A100-SXM4-40GB', slot: 'Slot 2', health: 'OK' });
    expect(isGpuDevice(a100)).toBe(true);
    expect(gpuFromPcie(a100)).toMatchObject({ model: 'A100-SXM4-40GB', memoryGiB: 40, slot: 'Slot 2', source: 'pcie' });

    const nvswitch = normalizePcieDevice({ Id: '00_C9_00', Name: '00_C9_00', Manufacturer: '10DE1AF1', Description: '10DE OTHER Slot 12', DeviceType: 'Simulated' }, null);
    expect(isGpuDevice(nvswitch)).toBe(false);
    const chipset = normalizePcieDevice({ Id: '00_B0_05', Name: '00_B0_05', Manufacturer: '10221482', Description: '1022 UNCL Onboard', DeviceType: 'Simulated' }, null);
    expect(chipset).toMatchObject({ manufacturer: 'AMD', vendorId: '1022', slot: 'Onboard', name: null });
    expect(isGpuDevice(chipset)).toBe(false);
  });

  it('finds an L4 by its function class (ASRockRack) and not the board VGA chip (HPE Matrox, ASPEED)', () => {
    // 10.12.14.44
    const l4 = normalizePcieDevice({ Id: '00_01_00', Name: '00_01_00', Manufacturer: '10DE27B8', Description: '10DE NIC Slot 21', DeviceType: 'SingleFunction' }, { DeviceClass: 'DisplayController', VendorId: '0x10DE', DeviceId: '0x27B8' });
    expect(l4).toMatchObject({ deviceClass: 'DisplayController', model: 'L4', slot: 'Slot 21' });
    expect(isGpuDevice(l4)).toBe(true);
    expect(gpuFromPcie(l4).memoryGiB).toBe(24);
    // 10.12.14.36 (iLO 5): decimal ids, embedded video
    const matrox = normalizePcieDevice({ Id: '132', Name: 'Embedded Video Controller', Manufacturer: '', Model: '' }, { DeviceClass: 'DisplayController', VendorId: '4139', DeviceId: '1336' });
    expect(matrox).toMatchObject({ name: 'Embedded Video Controller', vendorId: '102B', manufacturer: 'Matrox' });
    expect(isGpuDevice(matrox)).toBe(false);
    // 10.12.14.46 (Gigabyte): named devices, no function read
    const aspeed = normalizePcieDevice({ Id: '00_04_00', Name: 'ASPEED Graphics Family', Manufacturer: 'ASPEED Technology, Inc.', Model: 'ASPEED Graphics Family' }, null);
    expect(isGpuDevice(aspeed)).toBe(false);
    const nic = normalizePcieDevice({ Id: '135', Name: '10Gb 2-port Base-T BCM57416 OCP3 Adapter', Manufacturer: 'Broadcom', Model: 'P10095-001' }, { DeviceClass: 'NetworkController', VendorId: '5348', DeviceId: '5848' });
    expect(nic).toMatchObject({ manufacturer: 'Broadcom', vendorId: '14E4' });
    expect(isGpuDevice(nic)).toBe(false);
  });

  it('counts the GPUs a Gigabyte G-series BMC lists only as "NVIDIA Corporation" / "Not Available" (no function, no ids)', () => {
    // Lab GPU server: eight NVIDIA rows, four PMC-Sierra PCIe switches, the Mellanox NIC and the ASPEED VGA, all named from pci.ids
    const gpu = normalizePcieDevice({ Id: '0000_41_00', Name: 'Not Available', Manufacturer: 'NVIDIA Corporation', Model: 'Not Available', Status: { Health: 'OK', State: 'Enabled' } }, null);
    expect(gpu).toMatchObject({ name: null, model: null, manufacturer: 'NVIDIA Corporation', vendorId: '10DE', deviceId: null });
    expect(isGpuDevice(gpu)).toBe(true);
    expect(gpuFromPcie(gpu)).toMatchObject({ name: 'NVIDIA GPU (model not reported by the BMC)', model: null, memoryGiB: null, source: 'pcie' });

    const pcieSwitch = normalizePcieDevice({ Id: '0000_40_00', Name: 'Not Available', Manufacturer: 'PMC-Sierra Inc.', Model: 'Not Available' }, null);
    expect(pcieSwitch).toMatchObject({ name: null, vendorId: null });
    expect(isGpuDevice(pcieSwitch)).toBe(false);
    const mlx = normalizePcieDevice({ Id: '0000_c1_00', Name: 'MT27710 Family [ConnectX-4 Lx]', Manufacturer: 'Mellanox Technologies', Model: 'MT27710 Family [ConnectX-4 Lx]', FirmwareVersion: '14.26.10.40' }, null);
    expect(mlx.vendorId).toBe('15B3');
    expect(isGpuDevice(mlx)).toBe(false);
    const vga = normalizePcieDevice({ Id: '0000_c3_00', Name: 'ASPEED Graphics Family', Manufacturer: 'ASPEED Technology, Inc.', Model: 'ASPEED Graphics Family' }, null);
    expect(vga.vendorId).toBe('1A03');
    expect(isGpuDevice(vga)).toBe(false);
    // "NVIDIA Mellanox" is the NIC vendor, not a GPU
    expect(vendorIdFromName('NVIDIA Mellanox')).toBe('15B3');
    // A function with the real ids still wins over the name
    const named = normalizePcieDevice({ Id: '0000_41_00', Name: 'Not Available', Manufacturer: 'NVIDIA Corporation' }, { VendorId: '0x10DE', DeviceId: '0x20B5', DeviceClass: 'DisplayController' });
    expect(named).toMatchObject({ deviceId: '20B5', model: 'A100 PCIe 80GB' });
  });

  it('names an RTX PRO 6000 that AMI (ASRock Rack TURIN2D16-2T) lists by its slot "PCIE1"', () => {
    // The fields as IronWatch stored them for 10.12.14.190: the name is the slot, the function has the ids
    const fn = { DeviceClass: 'DisplayController', VendorId: '0x10DE', DeviceId: '0x2BB5' };
    const d = normalizePcieDevice({ Id: '00_21_00', Name: 'PCIE1', Manufacturer: 'NVIDIA', Status: { Health: 'OK', State: 'Enabled' } }, fn);
    expect(d).toMatchObject({ name: 'RTX PRO 6000 Blackwell Server Edition', slot: 'PCIE1', vendorId: '10DE', deviceId: '2BB5' });
    expect(isGpuDevice(d)).toBe(true);
    expect(gpuFromPcie(d)).toMatchObject({ name: 'RTX PRO 6000 Blackwell Server Edition', model: 'RTX PRO 6000 Blackwell Server Edition', memoryGiB: 96, slot: 'PCIE1' });
    // A card the table does not know keeps the slot as its name, but the slot is not repeated as the model
    const unknown = normalizePcieDevice({ Id: '00_C1_00', Name: 'PCIE4', Manufacturer: 'NVIDIA' }, { ...fn, DeviceId: '0x9999' });
    expect(unknown).toMatchObject({ name: 'PCIE4', slot: 'PCIE4' });
    expect(gpuFromPcie(unknown)).toMatchObject({ name: 'PCIE4', model: null, slot: 'PCIE4' });
    // A slot given by the BMC itself still wins
    const labelled = normalizePcieDevice({ Id: '00_E1_00', Name: 'PCIE5', Manufacturer: '', Slot: { Location: { PartLocation: { ServiceLabel: 'Riser 1' } } } }, { VendorId: '0x1000', DeviceId: '0x005D' });
    expect(labelled).toMatchObject({ name: 'PCIE5', slot: 'Riser 1' });
  });

  it('reads a GPU that iDRAC / iLO list under Processors', () => {
    const r = { Id: 'Video.Slot.3-1', Name: 'GPU 1', ProcessorType: 'GPU', Manufacturer: 'NVIDIA', Model: 'NVIDIA A100-PCIE-40GB', MemorySummary: { TotalMemorySizeMiB: 40960 }, FirmwareVersion: '92.00.45.00.03', SerialNumber: '1322120012345', Location: { PartLocation: { ServiceLabel: 'PCIe Slot 3' } }, Status: { Health: 'OK', State: 'Enabled' } };
    expect(isGpuProcessor(r)).toBe(true);
    expect(isGpuProcessor({ ProcessorType: 'CPU' })).toBe(false);
    expect(normalizeGpuProcessor(r)).toMatchObject({ id: 'Video.Slot.3-1', model: 'NVIDIA A100-PCIE-40GB', memoryGiB: 40, slot: 'PCIe Slot 3', serialNumber: '1322120012345', source: 'processor', health: 'OK' });
  });
});

describe('DIMM sizes', () => {
  it('snaps BMC capacities to the module size sold (iDRAC7 reports ~15,600 MiB for 16 GB)', () => {
    expect(dimmGiB(15667)).toBe(16);
    expect(dimmGiB(16384)).toBe(16);
    expect(dimmGiB(32768)).toBe(32);
    expect(dimmGiB(24576)).toBe(24);
    expect(dimmGiB(20480)).toBe(20); // not a module size: kept as reported
  });

  it('fills the module type from the part number when the BMC leaves it out', () => {
    const d = normalizeMemory({ Id: 'A1', DeviceLocator: 'DIMM A1', CapacityMiB: 15667, MemoryDeviceType: 'DDR3', PartNumber: 'M393B2G70BH0-YK0', Status: { State: 'Enabled', Health: 'OK' } });
    expect(d.sizeGiB).toBe(16);
    expect(d.moduleType).toBe('RDIMM');
  });
});
