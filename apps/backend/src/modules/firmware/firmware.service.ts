import { Injectable, NotFoundException, BadRequestException, Logger, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { FirmwareStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationDto, paginate } from '../../common/dto/pagination.dto';
import { AssetsService } from '../assets/assets.service';
import { AccessService } from '../../common/access/access.service';
import { FIRMWARE_EXTENSIONS, removeUploadFile } from '../../common/utils/upload-files';

export interface UploadFirmwareMeta {
  component?: string;
  targetVersion?: string;
}

const STARTABLE: FirmwareStatus[] = ['PENDING', 'SCHEDULED'];
const CANCELLABLE: FirmwareStatus[] = ['PENDING', 'SCHEDULED', 'RUNNING', 'UPLOADING', 'VALIDATING'];
/** Updates that are over and will never read their file again (COMPLETED keeps it for a rollback). */
const FINISHED_WITHOUT_FILE: FirmwareStatus[] = ['CANCELLED', 'FAILED'];

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

function versionFromFilename(name: string): string {
  const m = name.match(/(\d+(?:\.\d+){1,3})/);
  return m ? m[1] : name.replace(/\.[^.]+$/, '');
}

type UpdateRow = Prisma.FirmwareUpdateGetPayload<{ include: { asset: { select: { id: true; hostname: true } } } }>;

@Injectable()
export class FirmwareService {
  private readonly logger = new Logger(FirmwareService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly assetsService: AssetsService,
    @InjectQueue('firmware') private readonly firmwareQueue: Queue,
    @Optional() private readonly access?: AccessService,
  ) {}

  /** The servers the signed-in user may see (all of them when unrestricted). */
  async assetScope(): Promise<Prisma.AssetWhereInput> {
    return (await this.access?.assetWhere()) ?? {};
  }

  serialize(u: UpdateRow) {
    return {
      id: u.id,
      assetId: u.assetId,
      assetHostname: u.asset?.hostname ?? u.assetId,
      component: u.component ?? 'firmware',
      fromVersion: u.currentVersion ?? '—',
      toVersion: u.targetVersion,
      filename: u.filename,
      fileSize: u.fileSize ? Number(u.fileSize) : null,
      checksum: u.checksum,
      status: u.status,
      progress: u.progress ?? 0,
      scheduledAt: u.scheduledAt?.toISOString(),
      startedAt: u.startedAt?.toISOString(),
      completedAt: u.completedAt?.toISOString(),
      errorMessage: u.errorMessage,
      createdAt: u.createdAt.toISOString(),
    };
  }

  async uploadFirmware(
    assetId: string,
    orgId: string,
    file: Express.Multer.File,
    userId: string,
    meta: UploadFirmwareMeta = {},
  ) {
    if (!file?.path) throw new BadRequestException(`No firmware file received (allowed: ${FIRMWARE_EXTENSIONS.join(', ')})`);
    const asset = await this.assetsService.findOne(assetId, orgId).catch(async (err: unknown) => {
      await removeUploadFile('firmware', file.path);
      throw err;
    });

    const component = (meta.component ?? 'bmc').toLowerCase();
    const currentVersion = component === 'bios' ? asset.biosVersion : asset.firmwareVersion;
    const checksum = await sha256File(file.path).catch(() => null);

    const update = await this.prisma.firmwareUpdate.create({
      data: {
        assetId,
        uploadedById: userId,
        targetVersion: meta.targetVersion?.trim() || versionFromFilename(file.originalname),
        currentVersion: currentVersion ?? undefined,
        filename: file.originalname,
        filePath: file.path,
        fileSize: BigInt(file.size),
        checksum,
        checksumAlgo: 'sha256',
        component,
        status: 'PENDING',
        progress: 0,
      },
      include: { asset: { select: { id: true, hostname: true } } },
    });

    this.logger.log(`Firmware uploaded: ${file.originalname} (${component}) for asset ${assetId} by ${userId}`);
    return this.serialize(update);
  }

  async scheduleUpdate(id: string, orgId: string, scheduledAt: Date) {
    const update = await this.getUpdateRow(id, orgId);
    if (!STARTABLE.includes(update.status)) {
      throw new BadRequestException(`Cannot schedule update in status: ${update.status}`);
    }
    if (isNaN(scheduledAt.getTime())) throw new BadRequestException('Invalid scheduledAt date');

    const row = await this.prisma.firmwareUpdate.update({
      where: { id },
      data: { scheduledAt, status: 'SCHEDULED' },
      include: { asset: { select: { id: true, hostname: true } } },
    });
    return this.serialize(row);
  }

  async startUpdate(id: string, orgId: string) {
    const update = await this.getUpdateRow(id, orgId);
    if (!STARTABLE.includes(update.status)) {
      throw new BadRequestException(`Cannot start update in status: ${update.status}`);
    }

    await this.prisma.firmwareUpdate.update({
      where: { id },
      data: { status: 'RUNNING', startedAt: new Date(), progress: 0, errorMessage: null },
    });

    const job = await this.firmwareQueue.add(
      'flash',
      { updateId: id, assetId: update.assetId, orgId },
      { attempts: 1, removeOnComplete: true, removeOnFail: false },
    );

    await this.prisma.firmwareUpdate.update({ where: { id }, data: { jobId: String(job.id) } });

    return { message: 'Firmware update started', updateId: id, jobId: String(job.id) };
  }

  async getUpdates(assetId: string, orgId: string, pagination: PaginationDto) {
    await this.assetsService.findOne(assetId, orgId);

    const where = { assetId };
    const [items, total] = await Promise.all([
      this.prisma.firmwareUpdate.findMany({
        where,
        include: { asset: { select: { id: true, hostname: true } } },
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.firmwareUpdate.count({ where }),
    ]);

    return paginate(items.map((u) => this.serialize(u)), total, pagination);
  }

  private async getUpdateRow(id: string, orgId: string): Promise<UpdateRow> {
    const update = await this.prisma.firmwareUpdate.findFirst({
      where: { id, asset: { organizationId: orgId } },
      include: { asset: { select: { id: true, hostname: true } } },
    });
    if (!update) throw new NotFoundException('Firmware update not found');
    return update;
  }

  async getUpdate(id: string, orgId: string) {
    return this.serialize(await this.getUpdateRow(id, orgId));
  }

  async cancelUpdate(id: string, orgId: string) {
    const update = await this.getUpdateRow(id, orgId);
    if (!CANCELLABLE.includes(update.status)) {
      throw new BadRequestException(`Cannot cancel update in status: ${update.status}`);
    }

    if (update.jobId) {
      try {
        const bullJob = await this.firmwareQueue.getJob(update.jobId);
        if (bullJob) await bullJob.remove();
      } catch (err) {
        this.logger.warn(`Failed to remove firmware queue job ${update.jobId}: ${err instanceof Error ? err.message : err}`);
      }
    }

    const row = await this.prisma.firmwareUpdate.update({
      where: { id },
      data: { status: 'CANCELLED', completedAt: new Date() },
      include: { asset: { select: { id: true, hostname: true } } },
    });
    await this.releaseFile(row.filePath);
    return this.serialize(row);
  }

  async rollback(id: string, orgId: string) {
    const update = await this.getUpdateRow(id, orgId);
    if (update.status !== 'COMPLETED') {
      throw new BadRequestException('Can only rollback a completed firmware update');
    }
    if (!update.currentVersion) {
      throw new BadRequestException('No previous version recorded for rollback');
    }

    const rollbackRow = await this.prisma.firmwareUpdate.create({
      data: {
        assetId: update.assetId,
        uploadedById: update.uploadedById,
        targetVersion: update.currentVersion,
        currentVersion: update.targetVersion,
        rollbackVersion: update.targetVersion,
        filename: update.filename,
        filePath: update.filePath,
        fileSize: update.fileSize,
        checksum: update.checksum,
        checksumAlgo: update.checksumAlgo,
        component: update.component,
        status: 'PENDING',
        progress: 0,
      },
    });

    return this.startUpdate(rollbackRow.id, orgId);
  }

  async listOrgUpdates(orgId: string, pagination: PaginationDto, status?: string) {
    const upper = status?.toUpperCase();
    const statusFilter = upper && (Object.values(FirmwareStatus) as string[]).includes(upper) ? (upper as FirmwareStatus) : undefined;
    const where: Prisma.FirmwareUpdateWhereInput = {
      asset: { AND: [{ organizationId: orgId }, await this.assetScope()] },
      ...(statusFilter && { status: statusFilter }),
    };

    const [items, total] = await Promise.all([
      this.prisma.firmwareUpdate.findMany({
        where,
        include: { asset: { select: { id: true, hostname: true } } },
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.firmwareUpdate.count({ where }),
    ]);

    return paginate(items.map((u) => this.serialize(u)), total, pagination);
  }

  // Used by the queue processor
  async setProgress(id: string, progress: number) {
    await this.prisma.firmwareUpdate.update({ where: { id }, data: { progress: Math.max(0, Math.min(100, Math.round(progress))) } });
  }

  async markCompleted(id: string) {
    const row = await this.prisma.firmwareUpdate.update({
      where: { id },
      data: { status: 'COMPLETED', progress: 100, completedAt: new Date() },
    });
    const versionField = row.component === 'bios' ? 'biosVersion' : 'firmwareVersion';
    await this.prisma.asset.update({ where: { id: row.assetId }, data: { [versionField]: row.targetVersion } });
    return row;
  }

  async markFailed(id: string, error: string) {
    const row = await this.prisma.firmwareUpdate.update({
      where: { id },
      data: { status: 'FAILED', completedAt: new Date(), errorMessage: error.slice(0, 1000) },
    });
    await this.releaseFile(row.filePath);
    return row;
  }

  /** Deletes a firmware file once no update still needs it: none pending, running, or completed (rollback). */
  private async releaseFile(filePath: string | null) {
    if (!filePath) return;
    const users = await this.prisma.firmwareUpdate.count({ where: { filePath, status: { notIn: FINISHED_WITHOUT_FILE } } });
    if (users === 0) await removeUploadFile('firmware', filePath);
  }
}
