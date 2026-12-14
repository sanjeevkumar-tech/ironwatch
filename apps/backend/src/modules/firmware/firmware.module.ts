import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { MulterModule } from '@nestjs/platform-express';
import { FirmwareService } from './firmware.service';
import { FirmwareController } from './firmware.controller';
import { FirmwareProcessor } from './firmware.processor';
import { AssetsModule } from '../assets/assets.module';
import { RedfishModule } from '../redfish/redfish.module';
import { FIRMWARE_EXTENSIONS, extensionFilter, uploadStorage } from '../../common/utils/upload-files';

@Module({
  imports: [
    BullModule.registerQueue({ name: 'firmware' }),
    MulterModule.register({
      storage: uploadStorage('firmware'),
      limits: { fileSize: 512 * 1024 * 1024, files: 1 }, // 512 MB
      fileFilter: extensionFilter(FIRMWARE_EXTENSIONS),
    }),
    AssetsModule,
    RedfishModule,
  ],
  controllers: [FirmwareController],
  providers: [FirmwareService, FirmwareProcessor],
  exports: [FirmwareService],
})
export class FirmwareModule {}
