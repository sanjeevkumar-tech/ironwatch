import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import axios, { AxiosInstance } from 'axios';
import { signedUploadPath } from '../../common/utils/upload-files';
import { PrismaService } from '../../prisma/prisma.service';
import { RedfishService } from '../redfish/redfish.service';
import { FirmwareService } from './firmware.service';

interface FlashJobData {
  updateId: string;
  assetId: string;
  orgId: string;
}

const POLL_INTERVAL_MS = 5000;
const POLL_TIMEOUT_MS = 20 * 60 * 1000;

@Processor('firmware')
export class FirmwareProcessor extends WorkerHost {
  private readonly logger = new Logger(FirmwareProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redfish: RedfishService,
    private readonly firmwareService: FirmwareService,
    private readonly configService: ConfigService,
  ) {
    super();
  }

  async process(job: Job<FlashJobData>) {
    if (job.name !== 'flash') throw new Error(`Unknown firmware job "${job.name}"`);
    return this.flash(job);
  }

  async flash(job: Job<FlashJobData>) {
    const { updateId } = job.data;
    const update = await this.prisma.firmwareUpdate.findUnique({ where: { id: updateId }, include: { asset: true } });
    if (!update) {
      this.logger.warn(`Firmware update ${updateId} vanished before flashing`);
      return;
    }
    if (update.status !== 'RUNNING') {
      this.logger.log(`Firmware update ${updateId} is ${update.status}; skipping`);
      return;
    }

    try {
      const client = await this.redfishClient(update.assetId, update.asset.organizationId);
      await this.firmwareService.setProgress(updateId, 10);

      const updateService = await client.get('/UpdateService');
      const simpleUpdate = updateService.data?.Actions?.['#UpdateService.SimpleUpdate'];
      if (!simpleUpdate?.target) {
        throw new Error('BMC does not expose UpdateService.SimpleUpdate');
      }

      const port = this.configService.get<number>('app.port', 4000);
      const publicBase = process.env.BACKEND_PUBLIC_URL || `http://${this.localAddress()}:${port}`;
      const imageUri = `${publicBase}${signedUploadPath('firmware', update.filePath)}`;

      const target = String(simpleUpdate.target).replace(/^\/redfish\/v1/, '');
      const resp = await client.post(target, { ImageURI: imageUri, TransferProtocol: 'HTTP' });
      await this.firmwareService.setProgress(updateId, 30);

      const taskUrl = (resp.headers?.location as string | undefined) ?? resp.data?.['@odata.id'];
      if (taskUrl) {
        await this.pollTask(client, String(taskUrl).replace(/^\/redfish\/v1/, ''), updateId);
      } else {
        await this.firmwareService.setProgress(updateId, 90);
      }

      await this.firmwareService.markCompleted(updateId);
      this.logger.log(`Firmware update ${updateId} completed on ${update.asset.hostname}`);
    } catch (err) {
      const msg = axios.isAxiosError(err)
        ? (err.response?.data as { error?: { message?: string } })?.error?.message || err.message
        : err instanceof Error ? err.message : String(err);
      this.logger.error(`Firmware update ${updateId} failed: ${msg}`);
      await this.firmwareService.markFailed(updateId, msg);
    }
  }

  /**
   * The same BMC client as every other Redfish call (IW-AUD-004): through the server's DC agent when it
   * has one, the private-address policy otherwise, and pinned to the BMC so a task Location or action
   * target that names another host is not followed there.
   */
  private async redfishClient(assetId: string, orgId: string): Promise<AxiosInstance> {
    const client = await this.redfish.openClient(assetId, orgId, 30_000);
    client.defaults.maxRedirects = 0;
    client.defaults.validateStatus = (s) => s >= 200 && s < 400;
    return client;
  }

  private async pollTask(client: AxiosInstance, taskPath: string, updateId: string) {
    const started = Date.now();
    while (Date.now() - started < POLL_TIMEOUT_MS) {
      const task = await client.get(taskPath);
      const state = String(task.data?.TaskState ?? task.data?.TaskStatus ?? '').toLowerCase();
      const pct = Number(task.data?.PercentComplete);
      if (!isNaN(pct)) await this.firmwareService.setProgress(updateId, 30 + pct * 0.6);

      if (['completed', 'ok'].includes(state)) return;
      if (['exception', 'killed', 'cancelled', 'interrupted'].includes(state)) {
        const msgs = (task.data?.Messages as Array<{ Message?: string }> | undefined)?.map((m) => m.Message).filter(Boolean);
        throw new Error(msgs?.join('; ') || `BMC task ended in state ${state}`);
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    throw new Error('Timed out waiting for BMC update task to finish');
  }

  private localAddress(): string {
    return process.env.BACKEND_HOST || 'localhost';
  }
}
