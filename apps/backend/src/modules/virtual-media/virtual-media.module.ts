import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { VirtualMediaService } from './virtual-media.service';
import { VirtualMediaController } from './virtual-media.controller';
import { AssetsModule } from '../assets/assets.module';
import { RedfishModule } from '../redfish/redfish.module';
import { VIRTUAL_MEDIA_EXTENSIONS, extensionFilter, uploadStorage } from '../../common/utils/upload-files';

@Module({
  imports: [
    MulterModule.register({
      storage: uploadStorage('virtual-media'),
      limits: { fileSize: 8 * 1024 * 1024 * 1024, files: 1 }, // 8 GB
      fileFilter: extensionFilter(VIRTUAL_MEDIA_EXTENSIONS),
    }),
    AssetsModule,
    RedfishModule,
  ],
  controllers: [VirtualMediaController],
  providers: [VirtualMediaService],
  exports: [VirtualMediaService],
})
export class VirtualMediaModule {}
