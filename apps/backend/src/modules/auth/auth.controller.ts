import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags, ApiBearerAuth, ApiResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';

import { AuthService } from './auth.service';
import { ChangePasswordDto, LdapLoginDto, LoginDto, RefreshTokenDto, SsoLoginDto, VerifyMfaDto } from './dto/login.dto';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { PortalRoute } from '../../common/decorators/portal-route.decorator';
import { OrgRole } from '@prisma/client';
import type { JwtPayload } from './interfaces/jwt-payload.interface';
import type { TokenPair } from './token.service';
import { assertCookieRequestFromApp, isWebClient } from '../../common/utils/web-client';
import { resolveEgressHost } from '../../common/utils/egress';
import { isIP } from 'net';
import { Audited } from '../../common/interceptors/bmc-audit.interceptor';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

/** Scope of the refresh-token cookie: the auth endpoints that need it (refresh, logout). */
const REFRESH_COOKIE_PATH = '/api/v1/auth';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The session lives in httpOnly cookies: the access token for every API call, the refresh token only
 * for /auth. A refresh rotates the refresh token, so its cookie is set again each time.
 */
function setSessionCookies(req: Request, res: Response, tokens: TokenPair) {
  const base = { httpOnly: true, secure: req.secure, sameSite: 'strict' as const }; // secure behind HTTPS (trust proxy)
  res.cookie('access_token', tokens.accessToken, { ...base, maxAge: tokens.expiresIn * 1000 });
  const refreshMs = tokens.refreshExpiresAt ? Math.max(0, tokens.refreshExpiresAt.getTime() - Date.now()) : WEEK_MS;
  // Sent to /auth/refresh and /auth/logout (which revokes it), nowhere else
  res.cookie('refresh_token', tokens.refreshToken, { ...base, path: REFRESH_COOKIE_PATH, maxAge: refreshMs });
}

/**
 * The web UI keeps no token in JavaScript (IW-AUD-008): it gets only the lifetime, the cookies carry the
 * rest. The phone app and API scripts (no X-Requested-With: IronWatch) still get the tokens in the body.
 */
function tokensFor(req: Request, tokens: TokenPair): Partial<TokenPair> {
  if (isWebClient(req)) return { expiresIn: tokens.expiresIn };
  const { refreshExpiresAt: _refreshExpiresAt, ...body } = tokens;
  return body;
}

class LogoutDto {
  @IsOptional() @IsBoolean() logoutAll?: boolean;
  @IsOptional() @IsString() @MaxLength(512) refreshToken?: string;
}

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Login with email/username and password' })
  @ApiResponse({ status: 200, description: 'Login successful' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  async login(
    @Body() loginDto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.login(
      loginDto,
      req.ip,
      req.headers['user-agent'],
    );

    if (!result.requiresMfa && result.tokens) {
      setSessionCookies(req, res, result.tokens);
      return { ...result, tokens: tokensFor(req, result.tokens) };
    }

    return result;
  }

  @Public()
  @Post('sso')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Sign in to the customer portal with a one-time link from the billing system' })
  async sso(@Body() dto: SsoLoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.ssoLogin(dto.token, req.ip, req.headers['user-agent']);
    setSessionCookies(req, res, result.tokens);
    return { ...result, tokens: tokensFor(req, result.tokens) };
  }

  @Public()
  @Get('ldap/enabled')
  @ApiOperation({ summary: 'Whether directory (LDAP / Active Directory) sign-in is switched on' })
  ldapEnabled() {
    return { enabled: this.authService.ldapEnabled() };
  }

  @Public()
  @Post('ldap/login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Login with LDAP / Active Directory credentials' })
  async ldapLogin(
    @Body() dto: LdapLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.ldapLogin(dto, req.ip, req.headers['user-agent']);

    if (result.tokens) {
      // The refresh cookie too: without it a directory user was signed out after 15 minutes
      setSessionCookies(req, res, result.tokens);
      return { ...result, tokens: tokensFor(req, result.tokens) };
    }

    return result;
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh access token using refresh token' })
  async refresh(
    @Body() dto: RefreshTokenDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const fromCookie = !dto.refreshToken;
    const refreshToken = dto.refreshToken || req.cookies?.refresh_token;
    if (!refreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }
    // The cookie alone: only the IronWatch app may use it (a forged refresh would revoke the session)
    if (fromCookie) assertCookieRequestFromApp(req);

    const tokens = await this.authService.refreshTokens(refreshToken, req.ip);
    setSessionCookies(req, res, tokens);
    return tokensFor(req, tokens);
  }

  @PortalRoute()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Logout from current session' })
  async logout(
    @CurrentUser() user: JwtPayload,
    @Body() body: LogoutDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken = body?.refreshToken || req.cookies?.refresh_token;
    await this.authService.logout(user.sub, user.sessionId, body?.logoutAll, refreshToken);

    res.clearCookie('access_token');
    res.clearCookie('refresh_token', { path: REFRESH_COOKIE_PATH });
    res.clearCookie('refresh_token', { path: '/api/v1/auth/refresh' }); // cookies set by older versions

    return { message: 'Logged out successfully' };
  }

  @PortalRoute()
  @Get('me')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Get current authenticated user profile' })
  async getMe(@CurrentUser() user: JwtPayload) {
    return this.authService.getMe(user.sub);
  }

  @PortalRoute()
  @PortalRoute()
  @Post('password')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Change your own password (signs out your other sessions)' })
  async changePassword(@CurrentUser() user: JwtPayload, @Body() dto: ChangePasswordDto) {
    await this.authService.changePassword(user.sub, dto.currentPassword, dto.newPassword, user.sessionId);
    return { message: 'Password changed. Other devices have been signed out.' };
  }

  @Post('mfa/setup')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Initialize MFA setup - returns QR code and secret' })
  @Audited({ action: 'MFA_SETUP_START', resource: 'user', self: true })
  async setupMfa(@CurrentUser() user: JwtPayload) {
    return this.authService.setupMfa(user.sub);
  }

  @PortalRoute()
  @Post('mfa/verify')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Verify MFA code and enable MFA for the account' })
  @Audited({ action: 'MFA_ENABLE', resource: 'user', self: true })
  async verifyMfa(@CurrentUser() user: JwtPayload, @Body() dto: VerifyMfaDto) {
    return this.authService.verifyAndEnableMfa(user.sub, dto.code);
  }

  @PortalRoute()
  @Post('mfa/disable')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Disable MFA (requires valid MFA code to confirm)' })
  @Audited({ action: 'MFA_DISABLE', resource: 'user', self: true })
  async disableMfa(@CurrentUser() user: JwtPayload, @Body() dto: VerifyMfaDto) {
    await this.authService.disableMfa(user.sub, dto.code);
    return { message: 'MFA disabled successfully' };
  }

  @Post('ldap/test')
  @Roles(OrgRole.ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Test LDAP server connectivity with given settings' })
  async testLdap(
    @Body() body: { host: string; port: number; bindDn: string; bindPassword: string; useTls?: boolean },
  ) {
    const port = Number(body.port || (body.useTls ? 636 : 389));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BadRequestException('The LDAP port must be a number from 1 to 65535');
    const host = String(body.host ?? '').trim();
    // An LDAP server must be a public address in production: this test may not probe the database,
    // Redis or other internal ports (IW-AUD-022). The checked address is the one connected to.
    const address = await resolveEgressHost(host, 'The LDAP server');
    const { Client, InvalidCredentialsError } = await import('ldapts');
    const target = address.includes(':') ? `[${address}]` : address;
    const client = new Client({
      url: `${body.useTls ? 'ldaps' : 'ldap'}://${target}:${port}`,
      timeout: 5000,
      connectTimeout: 5000,
      // The certificate is still checked against the name the admin typed
      ...(body.useTls && { tlsOptions: { servername: isIP(host.replace(/^\[|\]$/g, '')) ? undefined : host } }),
    });
    try {
      // Without LDAPS the bind password still never goes out in clear: StartTLS first (IW-AUD-062)
      if (!body.useTls) {
        const name = host.replace(/^\[|\]$/g, '');
        await client.startTLS({ host: name, ...(!isIP(name) && { servername: name }), minVersion: 'TLSv1.2' });
      }
      await client.bind(body.bindDn, body.bindPassword);
      return { success: true, message: 'LDAP connection successful' };
    } catch (err: unknown) {
      // One answer for every network failure, so the test cannot tell open, closed and filtered ports apart
      if (err instanceof InvalidCredentialsError) return { success: false, message: 'The LDAP server rejected the bind DN or password.' };
      this.logger.warn(`LDAP test to ${host}:${port} failed: ${err instanceof Error ? err.message : String(err)}`);
      return {
        success: false,
        message: 'Could not connect to the LDAP server over TLS or sign in. Check the host, port, TLS setting and bind DN; without LDAPS the server must offer StartTLS, passwords are never sent in clear.',
      };
    } finally {
      await client.unbind().catch(() => undefined);
    }
  }
}
