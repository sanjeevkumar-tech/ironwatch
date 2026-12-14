import { Body, Controller, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { NotificationsService, AlertNotification } from './notifications.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { IsEmail, IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';

class TestEmailDto {
  @IsEmail() to: string;
  @IsOptional() @IsString() @MaxLength(200) subject?: string;
  @IsOptional() @IsString() @MaxLength(2000) message?: string;
}

class TestSlackDto {
  @IsUrl({ protocols: ['https'], require_protocol: true }) webhookUrl: string;
  @IsOptional() @IsString() @MaxLength(2000) message?: string;
}

class TestWebhookDto {
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true, require_tld: false }) url: string;
}

@ApiTags('Notifications')
@ApiBearerAuth('JWT-auth')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Post('test/email')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Send a test email notification' })
  testEmail(@Body() body: TestEmailDto) {
    return this.notificationsService
      .sendEmail(
        body.to,
        body.subject || 'Webyne IronWatch Test Email',
        body.message || 'This is a test notification from Webyne IronWatch.',
      )
      .then((success) => ({ success }));
  }

  @Post('test/slack')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Send a test Slack notification' })
  testSlack(@Body() body: TestSlackDto) {
    return this.notificationsService
      .sendSlack(body.webhookUrl, { text: body.message || 'Webyne IronWatch test notification' })
      .then((success) => ({ success }));
  }

  @Post('test/webhook')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Send a test webhook notification' })
  testWebhook(@Body() body: TestWebhookDto) {
    return this.notificationsService
      .sendWebhook(body.url, {
        event: 'test',
        message: 'Webyne IronWatch test webhook',
        timestamp: new Date().toISOString(),
      })
      .then((success) => ({ success }));
  }

  @Post('alert')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Send an alert notification via a specific channel' })
  sendAlert(
    @Body()
    body: {
      channel: { type: string; config: Record<string, unknown> };
      alert: AlertNotification;
    },
  ) {
    return this.notificationsService
      .sendAlert(body.channel, { ...body.alert, timestamp: new Date(body.alert.timestamp) })
      .then(() => ({ success: true }));
  }
}
