import { Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { join } from 'path';
import { FirmwareStatus, MountStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UploadKind, uploadDir, verifyUploadSignature } from '../../common/utils/upload-files';

/** A firmware file is downloadable only while an update that flashes it is running. */
const FIRMWARE_IN_USE: FirmwareStatus[] = ['RUNNING', 'UPLOADING', 'VALIDATING'];
/** A virtual-media image is downloadable only while it is (being) mounted on a server. */
const MEDIA_IN_USE: MountStatus[] = ['MOUNTING', 'MOUNTED'];

const LINK = /^\/(firmware|virtual-media)\/([A-Za-z0-9_-]{43})\/([^/]+)$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/**
 * Serves /uploads to BMCs (IW-AUD-025): replaces the old static folder, which handed any file to
 * anyone who knew its name. A request needs a valid signed link and a file that is in use right now;
 * everything else is a plain 404, so the answer does not say whether a file exists.
 */
@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async inUse(kind: UploadKind, name: string): Promise<boolean> {
    const filePath = join(uploadDir(kind), name);
    if (kind === 'firmware') {
      return (await this.prisma.firmwareUpdate.count({ where: { filePath, status: { in: FIRMWARE_IN_USE } } })) > 0;
    }
    return (await this.prisma.virtualMediaMount.count({ where: { status: { in: MEDIA_IN_USE }, media: { filePath } } })) > 0;
  }

  middleware() {
    // Never falls through to the API: anything under /uploads is answered here
    return (req: Request, res: Response) => {
      void this.serve(req, res).catch((err: unknown) => {
        this.logger.warn(`Upload download failed: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) notFound(res);
        else res.destroy();
      });
    };
  }

  private async serve(req: Request, res: Response) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
    const m = LINK.exec(req.path);
    if (!m) return notFound(res);
    const kind = m[1] as UploadKind;
    const signature = m[2];
    let name: string;
    try {
      name = decodeURIComponent(m[3]);
    } catch {
      return notFound(res);
    }
    if (!SAFE_NAME.test(name) || !verifyUploadSignature(kind, name, signature)) return notFound(res);
    if (!(await this.inUse(kind, name))) return notFound(res);

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    res.sendFile(join(uploadDir(kind), name), { dotfiles: 'deny', cacheControl: false }, (err) => {
      if (!err) return;
      if (!res.headersSent) notFound(res);
    });
  }
}

function notFound(res: Response) {
  res.status(404).type('text/plain').send('Not found');
}
