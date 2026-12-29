import { Test } from '@nestjs/testing';
import { DatabaseModule } from '../../../src/database/database.module.js';
import { PrismaService } from '../../../src/database/prisma.service.js';

describe('PrismaService', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('requires a database URL', () => {
    vi.stubEnv('DATABASE_URL', '');
    expect(() => new PrismaService()).toThrow('DATABASE_URL is required');
  });

  it('connects on Nest initialization and disconnects on shutdown', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://127.0.0.1/best');
    const app = await Test.createTestingModule({
      imports: [DatabaseModule],
    }).compile();
    const prisma = app.get(PrismaService);
    const connect = vi.spyOn(prisma, '$connect').mockResolvedValue();
    const query = vi.spyOn(prisma, '$queryRaw').mockResolvedValue([]);
    const disconnect = vi.spyOn(prisma, '$disconnect').mockResolvedValue();

    try {
      await app.init();
      expect(connect).toHaveBeenCalledOnce();
      expect(query).toHaveBeenCalledOnce();
      expect(disconnect).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('releases the pool when the startup query fails', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://127.0.0.1/best');
    const prisma = new PrismaService();
    vi.spyOn(prisma, '$connect').mockResolvedValue();
    vi.spyOn(prisma, '$queryRaw').mockRejectedValue(new Error('unavailable'));
    const disconnect = vi.spyOn(prisma, '$disconnect').mockResolvedValue();

    await expect(prisma.onModuleInit()).rejects.toThrow('unavailable');
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
