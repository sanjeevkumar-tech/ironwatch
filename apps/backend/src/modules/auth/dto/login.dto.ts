import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';

export class LoginDto {
  @ApiPropertyOptional({ example: 'admin@nexusbmc.local' })
  @IsOptional()
  @IsString()
  login?: string;

  @ApiPropertyOptional({ example: 'admin@nexusbmc.local' })
  @IsOptional()
  @IsString()
  email?: string;

  @ApiPropertyOptional({ example: 'admin' })
  @IsOptional()
  @IsString()
  username?: string;

  @ApiProperty({ example: 'Admin@NexusBMC2024!' })
  @IsNotEmpty()
  @IsString()
  password: string;

  @ApiPropertyOptional({ description: 'MFA TOTP code (6 digits)', example: '123456' })
  @IsOptional()
  @IsString()
  // 6-digit app code, or a backup code: XXXXX-XXXXX (11), or 8 hex from before IW-AUD-045
  @Length(6, 11)
  mfaCode?: string;

  /**
   * Sent by login pages built before this fix next to mfaCode. Not used: the code alone is checked.
   * Accepted so those pages are not refused with 400 (forbidNonWhitelisted).
   */
  @ApiPropertyOptional({ description: 'Ignored; accepted for older login pages' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  mfaToken?: string;

  @ApiPropertyOptional({ description: 'Organization ID to context switch into' })
  @IsOptional()
  @IsString()
  organizationId?: string;
}

export class RefreshTokenDto {
  @ApiPropertyOptional({ description: 'Refresh token (falls back to the refresh_token cookie when omitted)' })
  @IsOptional()
  @IsString()
  refreshToken?: string;
}

export class LogoutDto {
  @ApiPropertyOptional({ description: 'Logout from all devices' })
  @IsOptional()
  logoutAll?: boolean;
}

export class ForgotPasswordDto {
  @ApiProperty({ example: 'user@nexusbmc.local' })
  @IsNotEmpty()
  @IsEmail()
  email: string;
}

export class ResetPasswordDto {
  @ApiProperty({ description: 'Password reset token' })
  @IsNotEmpty()
  @IsString()
  token: string;

  @ApiProperty({ description: 'New password', minLength: 8 })
  @IsNotEmpty()
  @IsString()
  @Length(8, 128)
  password: string;
}

/** Someone invited to IronWatch sets their name and password from the invitation link. */
export class AcceptInviteDto {
  @ApiProperty({ description: 'New password', minLength: 10 })
  @IsNotEmpty()
  @IsString()
  @Length(10, 128)
  @Matches(/^(?=.*[A-Za-z])(?=.*\d).+$/, { message: 'Password needs at least 10 characters with letters and numbers' })
  password: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @Length(1, 60)
  firstName?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @Length(1, 60)
  lastName?: string;
}

export class ChangePasswordDto {
  @ApiProperty({ description: 'Current password' })
  @IsNotEmpty()
  @IsString()
  currentPassword: string;

  @ApiProperty({ description: 'New password', minLength: 10 })
  @IsNotEmpty()
  @IsString()
  @Length(10, 128)
  @Matches(/^(?=.*[A-Za-z])(?=.*\d).+$/, { message: 'New password needs at least 10 characters with letters and numbers' })
  newPassword: string;
}

export class VerifyMfaDto {
  @ApiProperty({ description: 'TOTP code from authenticator app', example: '123456' })
  @IsNotEmpty()
  @IsString()
  @Length(6, 8)
  code: string;
}

export class LdapLoginDto {
  @ApiProperty({ example: 'jdoe' })
  @IsNotEmpty()
  @IsString()
  username: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  password: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  organizationId?: string;

  @ApiPropertyOptional({ description: '2-step code, when the account uses 2-step sign-in' })
  @IsOptional()
  @IsString()
  @Length(6, 8)
  mfaCode?: string;
}


export class SsoLoginDto {
  @ApiProperty({ description: 'One-time token from the billing system sign-in link' })
  @IsNotEmpty()
  @IsString()
  @Length(40, 64)
  token: string;
}
