import 'dotenv/config';
import { ACCESS_TOKEN_TTL_SECONDS } from '@best/contracts';
import { Module } from '@nestjs/common';
import { JwtModule, type JwtModuleOptions } from '@nestjs/jwt';
import { ThrottlerModule } from '@nestjs/throttler';
import { DatabaseModule } from '../../database/database.module.js';
import { AuthSessionLifecycle } from './auth-session-lifecycle.js';
import { AuthSessionService } from './auth-session.service.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { PasswordService } from './password.service.js';

function jwtOptions(): JwtModuleOptions {
  const secret = process.env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret.trim()) < 32) {
    throw new Error('JWT_SECRET must contain at least 32 bytes');
  }
  return {
    secret,
    signOptions: { algorithm: 'HS256', expiresIn: ACCESS_TOKEN_TTL_SECONDS },
    verifyOptions: { algorithms: ['HS256'] },
  };
}

@Module({
  imports: [
    DatabaseModule,
    JwtModule.registerAsync({ useFactory: jwtOptions }),
    ThrottlerModule.forRoot({
      // Express trust proxy is off. Count individual client IPs, including IPv6.
      ipv6SubnetPrefix: 128,
      throttlers: [{ limit: 10, ttl: 60_000, blockDuration: 0 }],
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthSessionLifecycle,
    AuthService,
    AuthSessionService,
    PasswordService,
    JwtAuthGuard,
  ],
  exports: [AuthSessionLifecycle, JwtAuthGuard, JwtModule],
})
export class AuthModule {}
