import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import * as nodemailer from 'nodemailer';
import { firstValueFrom } from 'rxjs';
import { EncryptionUtil } from '../../common/utils/encryption.util';
import { PrismaService } from '../../prisma/prisma.service';
import { PushService } from './push.service';
import { assertEgressUrl, egressRequestOptions } from '../../common/utils/egress';

/** A file sent along with a notice (email attachment, Telegram document). */
export interface Attachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface AlertNotification {
  title: string;
  message: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  assetId?: string;
  assetHostname?: string;
  ruleId?: string;
  ruleName?: string;
  /** Page the notification center opens (default: the alerts list for rule alerts, else the server) */
  link?: string;
  timestamp: Date;
}

export interface SlackMessage {
  text?: string;
  blocks?: unknown[];
  attachments?: unknown[];
}

/** WhatsApp through Meta's Cloud API (your own business number) or Twilio (incl. its free sandbox). */
export interface WhatsAppConfig {
  provider?: 'meta' | 'twilio';
  to?: string;
  // Meta Cloud API
  phoneNumberId?: string;
  accessToken?: string;
  templateName?: string;
  templateLanguage?: string;
  // Twilio
  accountSid?: string;
  authToken?: string;
  from?: string;
}

export interface TelegramChat {
  id: string;
  title: string;
  type: string;
}

/** Channel config fields that are secrets: encrypted at rest and never sent back to the browser. */
export const SECRET_CONFIG_KEYS = ['botToken', 'accessToken', 'authToken', 'webhookUrl'] as const;
const SEALED = 'enc:';

const SEVERITY_ICON: Record<AlertNotification['severity'], string> = { INFO: 'ℹ️', WARNING: '⚠️', CRITICAL: '🚨' };

/** Placeholder values from the .env templates count as "not configured". */
const isPlaceholder = (v?: string) => !v || /^(CHANGE_ME|your-|your_)/i.test(v) || v === 'your-email@gmail.com';

/** Comma, space or newline separated list. */
const splitList = (v: unknown) =>
  String(v ?? '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Tokens never contain whitespace; copying from a phone often adds some. */
export const stripSpaces = (v?: string) => String(v ?? '').replace(/\s+/g, '');

const escapeHtml =(s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Readable reason from a failed HTTP call to Telegram, Meta or Twilio. */
function providerError(err: unknown, provider: string): Error {
  if (axios.isAxiosError(err)) {
    const d = err.response?.data as
      | { description?: string; error?: { message?: string; error_user_msg?: string }; message?: string }
      | undefined;
    const reason = d?.description ?? d?.error?.error_user_msg ?? d?.error?.message ?? d?.message ?? err.message;
    return new Error(`${provider}: ${reason}`);
  }
  return new Error(`${provider}: ${err instanceof Error ? err.message : String(err)}`);
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private transporter: nodemailer.Transporter | null = null;

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly pushService?: PushService,
  ) {
    this.initializeSmtp();
  }

  private initializeSmtp() {
    const host = this.configService.get<string>('smtp.host');
    const user = this.configService.get<string>('smtp.user');
    const pass = this.configService.get<string>('smtp.password');
    if (!host || isPlaceholder(user) || isPlaceholder(pass)) {
      this.logger.warn('SMTP not configured (set SMTP_USER and SMTP_PASSWORD in .env); email alerts disabled');
      return;
    }

    const secure = this.configService.get<boolean>('smtp.secure') || false;
    this.transporter = nodemailer.createTransport({
      host,
      port: this.configService.get<number>('smtp.port') || 587,
      secure,
      // Without implicit TLS (465), STARTTLS is required: no fallback to sending the password in clear
      // when the upgrade is missing or stripped (IW-AUD-062). SMTP_REQUIRE_TLS=false for a lab relay.
      requireTLS: !secure && process.env.SMTP_REQUIRE_TLS !== 'false',
      tls: { minVersion: 'TLSv1.2' },
      auth: { user, pass },
    });

    this.logger.log(`SMTP ready (${host} as ${user})`);
  }

  get emailConfigured() {
    return this.transporter !== null;
  }

  /** The address alert emails come from, when email is set up. */
  get emailFrom(): string | null {
    return this.transporter ? (this.configService.get<string>('smtp.user') ?? null) : null;
  }

  async sendEmail(to: string, subject: string, body: string, attachments?: Attachment[]): Promise<boolean> {
    if (!this.transporter) {
      throw new BadRequestException(
        'Email is not set up on the server yet. Put SMTP_USER and SMTP_PASSWORD (a Gmail App Password) in the backend .env file and restart the backend.',
      );
    }
    const recipients = splitList(to);
    if (!recipients.length) throw new BadRequestException('Email channel has no recipient address');

    const user = this.configService.get<string>('smtp.user');
    const fromEmail = this.configService.get<string>('smtp.fromEmail');
    const fromName = this.configService.get<string>('smtp.fromName') || 'Webyne IronWatch';
    // Gmail only sends as the signed-in account (or its verified aliases)
    const address = fromEmail && !/nexusbmc\.local$/.test(fromEmail) ? fromEmail : user;

    await this.transporter.sendMail({
      from: `"${fromName}" <${address}>`,
      to: recipients.join(', '),
      subject,
      text: body,
      html: `<pre style="font-family:system-ui,sans-serif;font-size:14px;white-space:pre-wrap">${escapeHtml(body)}</pre>`,
      attachments: attachments?.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType })),
    });

    this.logger.log(`Email sent to ${recipients.join(', ')}: ${subject}`);
    return true;
  }

  async sendSlack(webhookUrl: string, message: SlackMessage): Promise<boolean> {
    if (!webhookUrl) throw new BadRequestException('Slack channel has no webhook URL');
    // Admin-supplied URL: public hosts only, re-checked on connect, no redirects (IW-AUD-022)
    const url = await assertEgressUrl(webhookUrl, 'The Slack webhook URL');
    await firstValueFrom(this.httpService.post(url.toString(), message, { ...egressRequestOptions(), headers: { 'Content-Type': 'application/json' } }));
    this.logger.log('Slack notification sent');
    return true;
  }

  async sendWebhook(url: string, payload: Record<string, unknown>): Promise<boolean> {
    if (!url) throw new BadRequestException('Webhook channel has no URL');
    const target = await assertEgressUrl(url, 'The webhook URL');
    await firstValueFrom(
      this.httpService.post(target.toString(), payload, {
        ...egressRequestOptions(),
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Webyne-IronWatch/1.0' },
      }),
    );
    // The host only: a webhook URL often carries its secret in the path or query
    this.logger.log(`Webhook notification sent to ${target.host}`);
    return true;
  }

  // ── Telegram ────────────────────────────────────────────────────────────────

  /** Sends to every chat id in `chatIds` (a person, a group or a channel). */
  async sendTelegram(botToken: string, chatIds: string, html: string): Promise<boolean> {
    botToken = stripSpaces(botToken);
    if (!botToken) throw new BadRequestException('Telegram channel has no bot token');
    const chats = splitList(chatIds);
    if (!chats.length) throw new BadRequestException('Telegram channel has no chat id');
    for (const chat of chats) {
      try {
        await axios.post(
          `https://api.telegram.org/bot${botToken}/sendMessage`,
          { chat_id: chat, text: html.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true },
          { timeout: 15000 },
        );
      } catch (err) {
        const e = providerError(err, 'Telegram');
        if (/chat not found/i.test(e.message)) {
          throw new Error(`Telegram: chat ${chat} not found. Open the bot in Telegram and press Start (or add it to the group) first.`);
        }
        if (/unauthorized|not found/i.test(e.message)) throw new Error('Telegram: the bot token is wrong. Copy it again from @BotFather.');
        throw e;
      }
    }
    this.logger.log(`Telegram notification sent to ${chats.length} chat(s)`);
    return true;
  }

  /** Sends a file (e.g. a PDF report) to every chat id, with a short caption. */
  async sendTelegramDocument(botToken: string, chatIds: string, file: Attachment, caption: string): Promise<boolean> {
    botToken = stripSpaces(botToken);
    const chats = splitList(chatIds);
    if (!botToken || !chats.length) throw new BadRequestException('Telegram channel needs a bot token and a chat id');
    for (const chat of chats) {
      const form = new FormData();
      form.append('chat_id', chat);
      form.append('caption', caption.slice(0, 1000));
      form.append('document', new Blob([new Uint8Array(file.content)], { type: file.contentType }), file.filename);
      try {
        await axios.post(`https://api.telegram.org/bot${botToken}/sendDocument`, form, { timeout: 60000 });
      } catch (err) {
        throw providerError(err, 'Telegram');
      }
    }
    this.logger.log(`Telegram document ${file.filename} sent to ${chats.length} chat(s)`);
    return true;
  }

  /** Chats that recently messaged the bot, so users can pick their chat id instead of hunting for it. */
  async findTelegramChats(botToken: string): Promise<{ bot: string; chats: TelegramChat[] }> {
    botToken = stripSpaces(botToken);
    if (!botToken) throw new BadRequestException('Bot token is required');
    try {
      const base = `https://api.telegram.org/bot${botToken}`;
      const me = await axios.get(`${base}/getMe`, { timeout: 10000 });
      const updates = await axios.get(`${base}/getUpdates`, { params: { limit: 100 }, timeout: 10000 });
      const chats = new Map<string, TelegramChat>();
      for (const u of (updates.data?.result ?? []) as Array<Record<string, { chat?: Record<string, unknown> } | undefined>>) {
        const chat = (u.message ?? u.channel_post ?? u.my_chat_member ?? u.edited_message)?.chat;
        if (!chat?.id) continue;
        const name = (chat.title as string) ?? [chat.first_name, chat.last_name].filter(Boolean).join(' ') ?? String(chat.username ?? chat.id);
        chats.set(String(chat.id), { id: String(chat.id), title: name || String(chat.id), type: String(chat.type ?? 'private') });
      }
      return { bot: `@${me.data?.result?.username ?? 'bot'}`, chats: [...chats.values()] };
    } catch (err) {
      const e = providerError(err, 'Telegram');
      if (/unauthorized|not found/i.test(e.message)) throw new BadRequestException('Telegram: the bot token is wrong. Copy it again from @BotFather.');
      if (/webhook/i.test(e.message)) throw new BadRequestException('Telegram: this bot has a webhook set, so chats cannot be listed. Enter the chat id by hand.');
      throw new BadRequestException(e.message);
    }
  }

  // ── WhatsApp ────────────────────────────────────────────────────────────────

  /**
   * Meta: with `templateName` a pre-approved template is sent, its single body variable {{1}}
   * filled with the alert (works any time). Without a template a plain text message is sent,
   * which WhatsApp only delivers within 24 h of the recipient last messaging your number.
   */
  async sendWhatsApp(cfg: WhatsAppConfig, text: string): Promise<boolean> {
    // Numbers may contain spaces (+91 98765 43210), so split only on commas, semicolons and new lines
    const to = String(cfg.to ?? '')
      .split(/[,;\n]+/)
      .map((n) => n.replace(/[^\d]/g, ''))
      .filter(Boolean);
    if (!to.length) throw new BadRequestException('WhatsApp channel has no recipient number');
    const provider = cfg.provider ?? (cfg.accountSid ? 'twilio' : 'meta');

    for (const number of to) {
      if (provider === 'twilio') {
        if (!cfg.accountSid || !cfg.authToken || !cfg.from) throw new BadRequestException('WhatsApp (Twilio) needs Account SID, Auth Token and the From number');
        const from = cfg.from.startsWith('whatsapp:') ? cfg.from : `whatsapp:+${cfg.from.replace(/[^\d]/g, '')}`;
        try {
          await axios.post(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}/Messages.json`,
            new URLSearchParams({ From: from, To: `whatsapp:+${number}`, Body: text.slice(0, 1500) }).toString(),
            { auth: { username: cfg.accountSid, password: cfg.authToken }, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 },
          );
        } catch (err) {
          throw providerError(err, 'WhatsApp (Twilio)');
        }
        continue;
      }

      if (!cfg.phoneNumberId || !cfg.accessToken) throw new BadRequestException('WhatsApp (Meta) needs the Phone number ID and an access token');
      // Template variables may not contain new lines, tabs or more than 4 spaces in a row
      const oneLine = text.replace(/\s*\n+\s*/g, ' | ').replace(/\s{2,}/g, ' ').slice(0, 1000);
      const body = cfg.templateName
        ? {
            messaging_product: 'whatsapp',
            to: number,
            type: 'template',
            template: {
              name: cfg.templateName,
              language: { code: cfg.templateLanguage || 'en' },
              components: [{ type: 'body', parameters: [{ type: 'text', text: oneLine }] }],
            },
          }
        : { messaging_product: 'whatsapp', to: number, type: 'text', text: { body: text.slice(0, 4000), preview_url: false } };
      try {
        await axios.post(`https://graph.facebook.com/v23.0/${encodeURIComponent(cfg.phoneNumberId)}/messages`, body, {
          headers: { Authorization: `Bearer ${cfg.accessToken}` },
          timeout: 15000,
        });
      } catch (err) {
        throw providerError(err, 'WhatsApp (Meta)');
      }
    }
    this.logger.log(`WhatsApp notification sent to ${to.length} number(s) via ${provider}`);
    return true;
  }

  // ── Channel secrets (bot tokens, access tokens) are stored encrypted ────────

  private get encKey() {
    return this.configService.get<string>('app.encryptionKey') ?? '';
  }

  /** Encrypts the secret fields of a channel config before it is saved. */
  sealConfig(config: Record<string, unknown>): Record<string, unknown> {
    const out = { ...config };
    for (const k of SECRET_CONFIG_KEYS) {
      const v = out[k];
      if (typeof v === 'string' && v && !v.startsWith(SEALED)) out[k] = SEALED + EncryptionUtil.encrypt(v, this.encKey);
    }
    return out;
  }

  private openConfig(config: Record<string, unknown>): Record<string, unknown> {
    const out = { ...config };
    for (const k of SECRET_CONFIG_KEYS) {
      const v = out[k];
      if (typeof v === 'string' && v.startsWith(SEALED)) out[k] = EncryptionUtil.decrypt(v.slice(SEALED.length), this.encKey);
    }
    return out;
  }

  // ── Dispatch ────────────────────────────────────────────────────────────────

  /** Sends one notice to every active alert channel of an organization; a failing channel does not stop the others. */
  async notifyOrganization(orgId: string, alert: AlertNotification, attachment?: Attachment): Promise<number> {
    if (!this.prisma) return 0;
    await this.push(orgId, alert);
    const channels = await this.prisma.alertChannel.findMany({ where: { organizationId: orgId, isActive: true } });
    let sent = 0;
    for (const ch of channels) {
      try {
        const channel = { type: ch.type, config: this.openConfig((ch.config ?? {}) as Record<string, unknown>) };
        if (attachment && channel.type === 'EMAIL') {
          const c = channel.config;
          await this.sendEmail((c.to ?? c.email) as string, `${alert.title} · Webyne IronWatch`, alert.message, [attachment]);
        } else {
          await this.sendAlert({ type: ch.type, config: (ch.config ?? {}) as Record<string, unknown> }, alert);
          if (attachment && channel.type === 'TELEGRAM') {
            await this.sendTelegramDocument(channel.config.botToken as string, channel.config.chatId as string, attachment, alert.title);
          }
        }
        sent++;
      } catch (err) {
        this.logger.warn(`Notice "${alert.title}" via ${ch.name} failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    return sent;
  }


  /** Alert to the IronWatch app on people's phones (never throws; push is extra to the channels). orgId null = super admins. */
  async push(orgId: string | null, alert: AlertNotification): Promise<void> {
    await this.record(orgId, alert);
    await this.pushService?.notify(orgId, alert).catch((err) => this.logger.warn(`Push "${alert.title}" failed: ${err instanceof Error ? err.message : err}`));
  }

  /** Keeps the notice for the notification center (never throws). */
  private async record(orgId: string | null, alert: AlertNotification) {
    await this.prisma?.appNotification
      .create({
        data: {
          organizationId: orgId,
          severity: alert.severity,
          title: alert.title.slice(0, 300),
          message: alert.message.slice(0, 4000),
          assetId: alert.assetId ?? null,
          assetHostname: alert.assetHostname ?? null,
          link: alert.link ?? (alert.ruleId ? '/alerts' : alert.assetId ? `/assets/${alert.assetId}` : null),
        },
      })
      .catch((err) => this.logger.warn(`Notice "${alert.title}" not kept for the notification center: ${err instanceof Error ? err.message : err}`));
  }

  /** Sends one alert through a channel; throws with a readable reason when it cannot be delivered. */
  async sendAlert(channel: { type: string; config: Record<string, unknown> }, alert: AlertNotification): Promise<void> {
    channel = { ...channel, config: this.openConfig(channel.config ?? {}) };
    const icon = SEVERITY_ICON[alert.severity] ?? '📢';
    const lines = [
      `Server: ${alert.assetHostname ?? alert.assetId ?? 'N/A'}`,
      `Rule: ${alert.ruleName ?? alert.ruleId ?? 'N/A'}`,
      `Message: ${alert.message}`,
      `Time: ${alert.timestamp.toLocaleString('en-IN', { timeZone: process.env.TZ || 'Asia/Kolkata' })}`,
    ];
    const plain = [`${icon} [${alert.severity}] ${alert.title}`, ...lines].join('\n');
    const c = channel.config;

    switch (channel.type) {
      case 'EMAIL':
        await this.sendEmail((c.to ?? c.email) as string, `[${alert.severity}] ${alert.title} · Webyne IronWatch`, plain);
        break;

      case 'SLACK':
        await this.sendSlack(c.webhookUrl as string, {
          text: `${icon} ${alert.title}`,
          blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `*${icon} Webyne IronWatch: ${alert.title}*\n${lines.join('\n')}` } }],
        });
        break;

      case 'WEBHOOK':
        await this.sendWebhook(c.url as string, {
          event: 'alert',
          severity: alert.severity,
          title: alert.title,
          message: alert.message,
          assetId: alert.assetId,
          assetHostname: alert.assetHostname,
          ruleId: alert.ruleId,
          ruleName: alert.ruleName,
          timestamp: alert.timestamp.toISOString(),
        });
        break;

      case 'TELEGRAM':
        await this.sendTelegram(
          c.botToken as string,
          c.chatId as string,
          [`${icon} <b>[${alert.severity}] ${escapeHtml(alert.title)}</b>`, ...lines.map(escapeHtml)].join('\n'),
        );
        break;

      case 'WHATSAPP':
        await this.sendWhatsApp(c as WhatsAppConfig, [`${icon} *[${alert.severity}] ${alert.title}*`, ...lines].join('\n'));
        break;

      default:
        throw new BadRequestException(`Sending through ${channel.type} is not supported`);
    }
  }
}
