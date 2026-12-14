import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NotFoundException } from '@nestjs/common';
import { FirmwareService } from './firmware.service';
import { uploadDir } from '../../common/utils/upload-files';

describe('FirmwareService file clean-up (IW-AUD-025)', () => {
  let root: string;
  let cwd: jest.SpyInstance;
  let file: string;
  let stillUsed: number;

  const prisma = {
    firmwareUpdate: {
      update: jest.fn(async () => ({ id: 'u1', filePath: file, status: 'FAILED' })),
      count: jest.fn(async () => stillUsed),
      create: jest.fn(),
    },
  };
  const assets = { findOne: jest.fn() };
  const service = new FirmwareService(prisma as never, assets as never, {} as never);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'iw-fw-'));
    cwd = jest.spyOn(process, 'cwd').mockReturnValue(root);
    mkdirSync(uploadDir('firmware'), { recursive: true });
  });
  afterAll(() => {
    cwd.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    file = join(uploadDir('firmware'), 'a1b2.bin');
    writeFileSync(file, 'fw');
  });

  it('deletes the file of a failed update that nothing else uses', async () => {
    stillUsed = 0;
    await service.markFailed('u1', 'BMC said no');
    expect(existsSync(file)).toBe(false);
  });

  it('keeps the file while another update still needs it (pending, running or completed for a rollback)', async () => {
    stillUsed = 1;
    await service.markFailed('u1', 'BMC said no');
    expect(existsSync(file)).toBe(true);
    expect(prisma.firmwareUpdate.count).toHaveBeenCalledWith({ where: { filePath: file, status: { notIn: ['CANCELLED', 'FAILED'] } } });
  });

  it('deletes the stored upload when the server is not found', async () => {
    assets.findOne.mockRejectedValueOnce(new NotFoundException('Asset not found'));
    await expect(
      service.uploadFirmware('nope', 'org1', { path: file, originalname: 'bmc.bin', size: 2 } as Express.Multer.File, 'user1'),
    ).rejects.toThrow('Asset not found');
    expect(existsSync(file)).toBe(false);
    expect(prisma.firmwareUpdate.create).not.toHaveBeenCalled();
  });
});
