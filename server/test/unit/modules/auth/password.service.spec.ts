import { Test } from '@nestjs/testing';
import argon2 from 'argon2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PasswordService } from '../../../../src/modules/auth/password.service.js';

const DEFAULT_ARGON2ID_PREFIX = '$argon2id$v=19$m=65536,t=3,p=4$';

// argon2 exposes overloaded functions, so tests use a narrow shape for spies.
interface Argon2SpyTarget {
  hash: (password: string, options?: { type: number }) => Promise<string>;
  verify: (passwordHash: string, password: string) => Promise<boolean>;
}

const argon2SpyTarget = argon2 as unknown as Argon2SpyTarget;

function captureError(action: () => Promise<unknown>): Promise<Error> {
  return action().then(
    () => {
      throw new Error('Expected action to reject');
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      return error as Error;
    },
  );
}

describe('PasswordService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves through Nest dependency injection', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [PasswordService],
    }).compile();

    try {
      expect(moduleRef.get(PasswordService)).toBeInstanceOf(PasswordService);
    } finally {
      await moduleRef.close();
    }
  });

  it('hashes with Argon2id defaults and a fresh random salt each time', async () => {
    const service = new PasswordService();
    const password = 'Synthetic-Pass-42';

    const first = await service.hash(password);
    const second = await service.hash(password);

    expect(first.startsWith(DEFAULT_ARGON2ID_PREFIX)).toBe(true);
    expect(second.startsWith(DEFAULT_ARGON2ID_PREFIX)).toBe(true);
    expect(first).not.toBe(second);

    const firstSalt = first.split('$')[4];
    const secondSalt = second.split('$')[4];
    expect(firstSalt).toHaveLength(22);
    expect(secondSalt).toHaveLength(22);
    expect(firstSalt).not.toBe(secondSalt);

    await expect(service.verify(first, password)).resolves.toBe(true);
    await expect(service.verify(second, password)).resolves.toBe(true);
  });

  it('rejects wrong passwords and exact case or whitespace variants', async () => {
    const service = new PasswordService();
    const password = '  SynThetic-Pass 42  ';
    const passwordHash = await service.hash(password);

    await expect(service.verify(passwordHash, password)).resolves.toBe(true);
    await expect(
      service.verify(passwordHash, 'Synthetic-Pass-42'),
    ).resolves.toBe(false);
    await expect(
      service.verify(passwordHash, password.toLowerCase()),
    ).resolves.toBe(false);
    await expect(
      service.verify(passwordHash, password.toUpperCase()),
    ).resolves.toBe(false);
    await expect(service.verify(passwordHash, password.trim())).resolves.toBe(
      false,
    );
    await expect(service.verify(passwordHash, ` ${password}`)).resolves.toBe(
      false,
    );
    await expect(service.verify(passwordHash, `${password} `)).resolves.toBe(
      false,
    );
  });

  it('accepts library-valid passwords without adding complexity or truncation rules', async () => {
    const service = new PasswordService();

    const emptyHash = await service.hash('');
    await expect(service.verify(emptyHash, '')).resolves.toBe(true);

    const shortHash = await service.hash('a');
    await expect(service.verify(shortHash, 'a')).resolves.toBe(true);

    const longPrefix = 'Synthetic-Long-Passphrase-'.repeat(4);
    const longHash = await service.hash(`${longPrefix}one`);
    await expect(service.verify(longHash, `${longPrefix}one`)).resolves.toBe(
      true,
    );
    await expect(service.verify(longHash, `${longPrefix}two`)).resolves.toBe(
      false,
    );
  });

  it('calls argon2 hash with the unmodified password and Argon2id type', async () => {
    const service = new PasswordService();
    const hashSpy = vi
      .spyOn(argon2SpyTarget, 'hash')
      .mockResolvedValue('synthetic-encoded-hash');
    const password = '  SynThetic Pass  ';

    await expect(service.hash(password)).resolves.toBe(
      'synthetic-encoded-hash',
    );

    expect(hashSpy).toHaveBeenCalledOnce();
    expect(hashSpy).toHaveBeenCalledWith(password, {
      type: argon2.argon2id,
    });
  });

  it('calls argon2 verify with the stored hash and unmodified password', async () => {
    const service = new PasswordService();
    const verifySpy = vi
      .spyOn(argon2SpyTarget, 'verify')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const passwordHash = 'synthetic-encoded-hash';
    const password = '  SynThetic Pass  ';

    await expect(service.verify(passwordHash, password)).resolves.toBe(true);
    await expect(service.verify(passwordHash, password)).resolves.toBe(false);

    expect(verifySpy).toHaveBeenCalledTimes(2);
    expect(verifySpy).toHaveBeenNthCalledWith(1, passwordHash, password);
    expect(verifySpy).toHaveBeenNthCalledWith(2, passwordHash, password);
  });

  it('sanitizes hashing failures without exposing secrets', async () => {
    const service = new PasswordService();
    const password = 'Synthetic-Secret-Password';
    vi.spyOn(argon2SpyTarget, 'hash').mockRejectedValue(
      new Error(`native hashing failure for ${password}`),
    );

    const error = await captureError(() => service.hash(password));

    expect(error.message).toBe('Password hashing failed');
    expect(error.message).not.toContain(password);
    expect(error.stack).not.toContain(password);
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined();
  });

  it('rejects verification failures instead of treating them as success', async () => {
    const service = new PasswordService();
    const passwordHash = 'synthetic-stored-hash';
    const password = 'Synthetic-Secret-Password';
    const verifySpy = vi
      .spyOn(argon2SpyTarget, 'verify')
      .mockRejectedValue(
        new Error(`native verification failure: ${passwordHash} ${password}`),
      );

    const error = await captureError(() =>
      service.verify(passwordHash, password),
    );

    expect(error.message).toBe('Password verification failed');
    expect(error.message).not.toContain(passwordHash);
    expect(error.message).not.toContain(password);
    expect(error.stack).not.toContain(password);
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined();
    expect(verifySpy).toHaveBeenCalledWith(passwordHash, password);
  });

  it('rejects malformed stored hashes without leaking the hash or password', async () => {
    const service = new PasswordService();
    const passwordHash = 'not-a-valid-encoded-hash';
    const password = 'Synthetic-Secret-Password';

    const error = await captureError(() =>
      service.verify(passwordHash, password),
    );

    expect(error.message).toBe('Password verification failed');
    expect(error.message).not.toContain(passwordHash);
    expect(error.message).not.toContain(password);
  });

  it('does not log passwords or hashes on success or failure', async () => {
    const service = new PasswordService();
    const passwordHash = 'synthetic-encoded-hash';
    const password = 'Synthetic-Secret-Password';
    const consoleSpies = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
      vi.spyOn(console, 'debug'),
    ];
    const hashSpy = vi
      .spyOn(argon2SpyTarget, 'hash')
      .mockResolvedValueOnce(passwordHash)
      .mockRejectedValueOnce(new Error(`hash failed ${password}`));
    const verifySpy = vi
      .spyOn(argon2SpyTarget, 'verify')
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(
        new Error(`verify failed ${passwordHash} ${password}`),
      );

    await expect(service.hash(password)).resolves.toBe(passwordHash);
    await expect(service.verify(passwordHash, password)).resolves.toBe(true);
    await expect(service.hash(password)).rejects.toThrow(
      'Password hashing failed',
    );
    await expect(service.verify(passwordHash, password)).rejects.toThrow(
      'Password verification failed',
    );

    expect(hashSpy).toHaveBeenCalledTimes(2);
    expect(verifySpy).toHaveBeenCalledTimes(2);
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
