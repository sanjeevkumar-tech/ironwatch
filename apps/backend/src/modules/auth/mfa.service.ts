import { Injectable, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { authenticator } from 'otplib';
import * as QRCode from 'qrcode';
import { generateBackupCodes, hashBackupCode, matchBackupCode, openMfaSecret, sealMfaSecret } from '../../common/utils/mfa-secret';

export interface MfaSetupResult {
  secret: string;
  qrCodeUrl: string;
  backupCodes: string[];
}

@Injectable()
export class MfaService {
  constructor(private configService: ConfigService) {
    authenticator.options = {
      window: 1,
      step: 30,
    };
  }

  generateSecret(): string {
    return authenticator.generateSecret(32);
  }

  async generateSetupData(email: string, secret: string): Promise<MfaSetupResult> {
    const appName = this.configService.get<string>('app.name', 'Webyne IronWatch');
    const otpAuthUrl = authenticator.keyuri(email, appName, secret);
    const qrCodeUrl = await QRCode.toDataURL(otpAuthUrl);
    const backupCodes = this.generateBackupCodes();

    return {
      secret,
      qrCodeUrl,
      backupCodes,
    };
  }

  /** Checks a code against the stored secret (encrypted, or plain from before IW-AUD-045). */
  verifyToken(token: string, stored: string): boolean {
    const secret = openMfaSecret(stored, this.key());
    if (!secret) return false;
    try {
      return authenticator.verify({ token: token.replace(/\s/g, ''), secret });
    } catch {
      return false;
    }
  }

  /** What goes into User.mfaSecret: the secret encrypted with ENCRYPTION_KEY. */
  sealSecret(secret: string): string {
    return sealMfaSecret(secret, this.key());
  }

  private key(): string {
    return this.configService.get<string>('app.encryptionKey') || process.env.ENCRYPTION_KEY || '0'.repeat(64);
  }

  /** Ten one-time codes, 50 bits each (XXXXX-XXXXX). */
  generateBackupCodes(count = 10): string[] {
    return generateBackupCodes(count);
  }

  hashBackupCode(code: string): string {
    return hashBackupCode(code, this.key());
  }

  validateBackupCode(inputCode: string, hashedCodes: string[]): number {
    const index = matchBackupCode(inputCode, hashedCodes, this.key());
    if (index === -1) {
      throw new BadRequestException('Invalid backup code');
    }
    return index;
  }
}
