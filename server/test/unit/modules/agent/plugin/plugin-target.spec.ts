import { Resolver } from 'node:dns/promises';
import { ErrorCode } from '@best/contracts';
import type { Request } from 'express';
import {
  checkedBinding,
  checkPluginDns,
  protectedDomains,
} from '../../../../../src/modules/agent/plugin/plugin-target.js';

const url = 'https://calendar.example.org/month';
const domains = ['best.example.org'];
const binding = checkedBinding(url, domains);
const denied = { code: ErrorCode.FORBIDDEN };
function dns() {
  return {
    cname: vi.spyOn(Resolver.prototype, 'resolveCname').mockResolvedValue([]),
    v4: vi
      .spyOn(Resolver.prototype, 'resolve4')
      .mockResolvedValue(['93.184.216.34']),
    v6: vi.spyOn(Resolver.prototype, 'resolve6').mockResolvedValue([]),
  };
}
function check(signal = new AbortController().signal) {
  return checkPluginDns(binding, domains, signal);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('protects host, origin, referrer and configured credential trees without doing DNS on registration', () => {
  const { cname } = dns();
  vi.stubEnv('PLUGIN_PROTECTED_DOMAINS', 'BEST.example.org, login.example.net');
  const hosts = protectedDomains({
    hostname: 'api.example.org',
    headers: {
      origin: 'https://web.example.org:444',
      referer: 'https://admin.example.org/login',
    },
  } as Request);
  for (const host of [
    'api.example.org',
    'web.example.org',
    'admin.example.org',
    'best.example.org',
    'a.login.example.net',
  ]) {
    expect(() => checkedBinding('https://' + host, hosts)).toThrow(
      expect.objectContaining(denied),
    );
  }
  expect(checkedBinding('https://notbest.example.org', hosts).path).toBe('/');
  expect(() => checkedBinding(url, ['.example.org'])).toThrow();
  expect(() => checkedBinding('https://127.0.0.1', hosts)).toThrow();
  expect(cname).not.toHaveBeenCalled();
});

it('checks each absolute alias and accepts single-family public DNS without fetching the page', async () => {
  const { cname, v4, v6 } = dns();
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error());
  cname.mockResolvedValueOnce(['CDN.example.org.']);
  v6.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENODATA' }));
  await check();
  expect(cname.mock.calls).toEqual([
    ['calendar.example.org.'],
    ['cdn.example.org.'],
  ]);
  expect(v4).toHaveBeenCalledWith('cdn.example.org.');
  v4.mockResolvedValueOnce([]);
  v6.mockResolvedValueOnce(['2606:2800:220:1:248:1893:25c8:1946']);
  await check();
  expect(fetch).not.toHaveBeenCalled();
});

it('denies protected, invalid, looping and ambiguous aliases before looking up their addresses', async () => {
  const { cname, v4 } = dns();
  for (const names of [
    ['a.best.example.org'],
    ['internal.local'],
    ['calendar.example.org.'],
    ['loop.nip.io'],
    ['a.example.org', 'b.example.org'],
    ['127.0.0.1'],
  ]) {
    cname.mockResolvedValueOnce(names);
    await expect(check()).rejects.toMatchObject(denied);
  }
  expect(v4).not.toHaveBeenCalled();
});

it('fails closed on private, mixed, reserved, wrong-family, missing or partial DNS answers', async () => {
  const { v4, v6 } = dns();
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '192.0.2.1',
    '100.64.0.1',
    '198.18.0.1',
    '168.63.129.16',
    '::1',
  ]) {
    v4.mockResolvedValueOnce(['93.184.216.34', ip]);
    await expect(check()).rejects.toMatchObject(denied);
  }
  for (const ip of [
    '::1',
    '::ffff:127.0.0.1',
    'fe80::1',
    'fc00::1',
    '2001:db8::1',
    '3fff::1',
    '93.184.216.34',
  ]) {
    v6.mockResolvedValueOnce([ip]);
    await expect(check()).rejects.toMatchObject(denied);
  }
  v4.mockResolvedValueOnce([]);
  await expect(check()).rejects.toMatchObject(denied);
  v6.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ETIMEOUT' }));
  await expect(check()).rejects.toMatchObject(denied);
});

it('cancels the request-local resolver and ignores a late result', async () => {
  const { cname, v4 } = dns();
  const abort = new AbortController();
  const cancel = vi.spyOn(Resolver.prototype, 'cancel');
  cname.mockImplementationOnce(async () => {
    abort.abort();
    return [];
  });
  await expect(check(abort.signal)).rejects.toMatchObject(denied);
  expect(cancel).toHaveBeenCalled();
  expect(v4).not.toHaveBeenCalled();
});
