import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UsersService } from './users.service';
import { CreateUserDto, UpdateUserDto } from './dto/user.dto';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { Roles } from '../../common/decorators/roles.decorator';
import { OrgRole } from '@prisma/client';
import { Audited } from '../../common/interceptors/bmc-audit.interceptor';

@ApiTags('Users')
@ApiBearerAuth('JWT-auth')
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'List all users' })
  findAll(@Query() pagination: PaginationDto, @CurrentUser() user: JwtPayload) {
    return this.usersService.findAll(pagination, user);
  }

  @Post()
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Create a new user' })
  @Audited({ action: 'USER_CREATE', resource: 'user', bodyFields: ['email', 'username', 'isActive', 'isSuperAdmin'], fieldNames: true })
  create(@Body() createUserDto: CreateUserDto, @CurrentUser() user: JwtPayload) {
    return this.usersService.create(createUserDto, user);
  }

  @Get(':id')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Get user by ID' })
  findOne(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.usersService.findOneFor(id, user);
  }

  @Patch(':id')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Update user' })
  @Audited({ action: 'USER_UPDATE', resource: 'user', idParam: 'id', bodyFields: ['isActive', 'isSuperAdmin'], fieldNames: true })
  update(@Param('id') id: string, @Body() updateUserDto: UpdateUserDto, @CurrentUser() user: JwtPayload) {
    return this.usersService.update(id, updateUserDto, user);
  }

  @Delete(':id')
  @Roles(OrgRole.ADMIN)
  @ApiOperation({ summary: 'Delete user' })
  @Audited({ action: 'USER_DELETE', resource: 'user', idParam: 'id' })
  remove(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.usersService.remove(id, user);
  }
}
