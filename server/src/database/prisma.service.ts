import 'dotenv/config';
import {
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnApplicationShutdown
{
  constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString?.trim()) {
      throw new Error('DATABASE_URL is required');
    }

    super({ adapter: new PrismaPg({ connectionString }) });
  }

  async onModuleInit() {
    try {
      await this.$connect();
      // The pg pool opens its first connection only when a query runs.
      await this.$queryRaw`SELECT 1`;
    } catch (error) {
      await this.$disconnect();
      throw error;
    }
  }

  async onApplicationShutdown() {
    await this.$disconnect();
  }
}
