import { Injectable, NotFoundException, BadRequestException, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { bmcHostOf } from '../../common/utils/bmc-host';
import axios, { AxiosInstance } from 'axios';
import { VIRTUAL_MEDIA_EXTENSIONS, removeUploadFile, signedUploadPath } from '../../common/utils/upload-files';
import { MountStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationDto, paginate } from '../../common/dto/pagination.dto';
import { AssetsService } from '../assets/assets.service';
import { CredentialsService } from '../assets/credentials.service';
import { RedfishService } from '../redfish/redfish.service';
import { AccessService } from '../../common/access/access.service';

const NO_REDFISH_NOTE = 'Tracked in Webyne IronWatch only: asset has no Redfish credentials, so the BMC was not told to attach the image';

function redfishError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { error?: { message?: string; '@Message.ExtendedInfo'?: Array<{ Message?: string }> } } | undefined;
    const ext = data?.error?.['@Message.ExtendedInfo']?.map((m) => m.Message).filter(Boolean).join('; ');
    return ext || data?.error?.message || err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

@Injectable()
export class VirtualMediaService {
  private readonly logger = new Logger(VirtualMediaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly assetsService: AssetsService,
    private readonly credentialsService: CredentialsService,
    private readonly configService: ConfigService,
    private readonly redfish: RedfishService,
    @Optional() private readonly access?: AccessService,
  ) {}

  async uploadMedia(orgId: string, file: Express.Multer.File, name: string, userId: string) {
    if (!file?.path) throw new BadRequestException(`No file received (allowed: ${VIRTUAL_MEDIA_EXTENSIONS.join(', ')})`);
    const ext = file.originalname.split('.').pop()?.toLowerCase();
    const media = await this.prisma.virtualMediaLibrary.create({
      data: {
        name: name || file.originalname,
        filename: file.originalname,
        filePath: file.path,
        fileSize: BigInt(file.size),
        mediaType: ext === 'img' ? 'IMG' : 'ISO',
        organizationId: orgId,
        uploadedById: userId,
      },
    });

    this.logger.log(`Virtual media uploaded: ${file.originalname} (${file.size} bytes) by user ${userId}`);
    return { ...media, fileSize: Number(media.fileSize) };
  }

  async getLibrary(orgId: string, pagination: PaginationDto) {
    const where = { organizationId: orgId };

    const [items, total] = await Promise.all([
      this.prisma.virtualMediaLibrary.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
        include: { _count: { select: { mounts: { where: { status: 'MOUNTED' } } } } },
      }),
      this.prisma.virtualMediaLibrary.count({ where }),
    ]);

    return paginate(items.map((m) => ({ ...m, fileSize: Number(m.fileSize) })), total, pagination);
  }

  private publicImageUrl(filePath: string): string {
    const port = this.configService.get<number>('app.port', 4000);
    const base = process.env.BACKEND_PUBLIC_URL || `http://${process.env.BACKEND_HOST || 'localhost'}:${port}`;
    return `${base}${signedUploadPath('virtual-media', filePath)}`;
  }

  /**
   * The BMC client of the Redfish module (IW-AUD-004): through the server's DC agent when it has one,
   * the private-address policy otherwise, pinned to the BMC. Null when the server has no Redfish login
   * or no address, then the mount is only tracked in IronWatch.
   */
  private async redfishClient(assetId: string, orgId: string): Promise<AxiosInstance | null> {
    const asset = await this.prisma.asset.findFirst({ where: { id: assetId, organizationId: orgId }, select: { hostname: true, ipmiAddress: true, ipAddress: true } });
    if (!asset || !bmcHostOf(asset)) return null;
    const creds = await this.credentialsService.findByAsset(assetId);
    if (!creds.some((c) => c.type === 'REDFISH')) return null;
    return this.redfish.openClient(assetId, orgId, 20_000);
  }

  /** Finds the first CD/DVD-capable VirtualMedia resource under the first Manager. */
  private async findMediaSlot(client: AxiosInstance): Promise<string> {
    const managers = await client.get('/Managers');
    const managerPath = (managers.data?.Members?.[0]?.['@odata.id'] as string | undefined)?.replace(/^\/redfish\/v1/, '');
    if (!managerPath) throw new Error('BMC exposes no Manager resource');
    const manager = await client.get(managerPath);
    const vmPath = (manager.data?.VirtualMedia?.['@odata.id'] as string | undefined)?.replace(/^\/redfish\/v1/, '');
    if (!vmPath) throw new Error('BMC Manager exposes no VirtualMedia collection');
    const collection = await client.get(vmPath);
    const members: string[] = (collection.data?.Members ?? []).map((m: { '@odata.id': string }) => m['@odata.id'].replace(/^\/redfish\/v1/, ''));
    for (const path of members) {
      const slot = await client.get(path);
      const types: string[] = slot.data?.MediaTypes ?? [];
      if (types.some((t) => /CD|DVD|USBStick/i.test(t))) return path;
    }
    if (members[0]) return members[0];
    throw new Error('BMC has no VirtualMedia slots');
  }

  async mountMedia(mediaId: string, assetId: string, orgId: string) {
    const media = await this.prisma.virtualMediaLibrary.findFirst({ where: { id: mediaId, organizationId: orgId } });
    if (!media) throw new NotFoundException('Virtual media not found');
    await this.assetsService.findOne(assetId, orgId);

    const existing = await this.prisma.virtualMediaMount.findFirst({
      where: { mediaId, assetId, status: { in: ['MOUNTED', 'MOUNTING'] } },
    });
    if (existing) throw new BadRequestException('Media is already mounted on this asset');

    const mount = await this.prisma.virtualMediaMount.create({ data: { mediaId, assetId, status: 'MOUNTING' } });

    let status: MountStatus = 'MOUNTED';
    let errorMessage: string | null = null;
    let client: AxiosInstance | null = null;
    try {
      client = await this.redfishClient(assetId, orgId);
    } catch (err) {
      await this.prisma.virtualMediaMount.update({ where: { id: mount.id }, data: { status: 'ERROR', errorMessage: redfishError(err) } });
      throw err;
    }
    if (client) {
      try {
        const slot = await this.findMediaSlot(client);
        await client.post(`${slot}/Actions/VirtualMedia.InsertMedia`, {
          Image: this.publicImageUrl(media.filePath),
          Inserted: true,
          WriteProtected: true,
        });
        this.logger.log(`Virtual media ${media.name} inserted on ${assetId} via ${slot}`);
      } catch (err) {
        status = 'ERROR';
        errorMessage = `BMC rejected InsertMedia: ${redfishError(err)}`;
        this.logger.warn(`Virtual media mount failed for ${assetId}: ${errorMessage}`);
      }
    } else {
      errorMessage = NO_REDFISH_NOTE;
    }

    const updated = await this.prisma.virtualMediaMount.update({
      where: { id: mount.id },
      data: { status, errorMessage, mountedAt: status === 'MOUNTED' ? new Date() : null },
      include: {
        media: { select: { id: true, name: true, filename: true, fileSize: true } },
        asset: { select: { id: true, hostname: true, ipAddress: true } },
      },
    });

    if (status === 'ERROR') throw new BadRequestException(errorMessage ?? 'Mount failed');
    return { ...updated, media: { ...updated.media, fileSize: Number(updated.media.fileSize) } };
  }

  async unmountMedia(mountId: string, orgId: string) {
    const mount = await this.prisma.virtualMediaMount.findFirst({
      where: { id: mountId, media: { organizationId: orgId } },
    });
    if (!mount) throw new NotFoundException('Mount not found');
    // Ejecting media changes the server: the same permission and scope as mounting it (IW-AUD-065)
    const asset = await this.assetsService.findOne(mount.assetId, orgId);
    await this.access?.assertCan(asset, 'manage');
    if (mount.status !== 'MOUNTED' && mount.status !== 'ERROR' && mount.status !== 'MOUNTING') {
      throw new BadRequestException('Media is not currently mounted');
    }

    let note: string | null = null;
    const client = await this.redfishClient(mount.assetId, orgId).catch((err: unknown) => {
      note = `BMC eject not sent (record cleared anyway): ${redfishError(err)}`;
      return null;
    });
    if (client) {
      try {
        const slot = await this.findMediaSlot(client);
        await client.post(`${slot}/Actions/VirtualMedia.EjectMedia`, {});
      } catch (err) {
        note = `BMC eject failed (record cleared anyway): ${redfishError(err)}`;
        this.logger.warn(`Virtual media eject failed for ${mount.assetId}: ${note}`);
      }
    }

    const updated = await this.prisma.virtualMediaMount.update({
      where: { id: mountId },
      data: { status: 'UNMOUNTED', unmountedAt: new Date(), errorMessage: note },
      include: {
        media: { select: { id: true, name: true } },
        asset: { select: { id: true, hostname: true } },
      },
    });

    this.logger.log(`Virtual media unmounted from mount ${mountId}`);
    return updated;
  }

  async getActiveMounts(orgId: string) {
    const where: Prisma.VirtualMediaMountWhereInput = {
      status: { in: ['MOUNTED', 'MOUNTING', 'ERROR'] },
      media: { organizationId: orgId },
      // Only mounts on servers in the user's scope (IW-AUD-065)
      asset: (await this.access?.assetWhere()) ?? {},
    };
    const mounts = await this.prisma.virtualMediaMount.findMany({
      where,
      include: {
        media: { select: { id: true, name: true, filename: true, fileSize: true } },
        asset: { select: { id: true, hostname: true, ipAddress: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    return { items: mounts.map((m) => ({ ...m, media: { ...m.media, fileSize: Number(m.media.fileSize) } })), total: mounts.length };
  }

  async deleteMedia(mediaId: string, orgId: string) {
    const media = await this.prisma.virtualMediaLibrary.findFirst({
      where: { id: mediaId, organizationId: orgId },
      include: { mounts: { where: { status: { in: ['MOUNTED', 'MOUNTING'] } } } },
    });
    if (!media) throw new NotFoundException('Virtual media not found');
    if (media.mounts.length > 0) {
      throw new BadRequestException('Cannot delete media that is currently mounted. Unmount it first.');
    }

    await this.prisma.virtualMediaLibrary.delete({ where: { id: mediaId } });
    await removeUploadFile('virtual-media', media.filePath);
    return { message: 'Virtual media deleted' };
  }
}
