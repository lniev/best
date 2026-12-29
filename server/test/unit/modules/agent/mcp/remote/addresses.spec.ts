import { Resolver } from 'node:dns/promises';
import { afterEach, expect, it, vi } from 'vitest';
import {
  isPublicAddress,
  resolvePublicAddresses,
} from '../../../../../../src/modules/agent/mcp/remote/addresses.js';
import { remoteTarget } from '../../../../../../src/modules/agent/mcp/remote/target.js';

const hostname = 'weather.example.org';
const signal = new AbortController().signal;
afterEach(() => {
  vi.restoreAllMocks();
});

it('accepts a canonical DNS authority, the HTTPS default port and an exact path', () => {
  expect(
    remoteTarget('https://weather.example.org:443/v1/clock-1.json'),
  ).toMatchObject({
    hostname,
    pathname: '/v1/clock-1.json',
  });
  expect(remoteTarget('https://weather.example.org').pathname).toBe('/');
});

it('rejects ambiguous endpoints, literal hosts, private suffixes and credential smuggling', () => {
  for (const endpoint of [
    'http://weather.example.org',
    'https://weather.example.org:444',
    'https://weather.example.org:0443',
    'https://weather.example.org./',
    'https://WEATHER.example.org',
    'https://u@weather.example.org',
    'https://weather.example.org?x',
    'https://weather.example.org#',
    'https://weather.example.org/../clock',
    'https://weather.example.org/%2e%2e/',
    'https://weather.example.org//host',
    'https://weather.example.org/%0a',
    'https://weather.example.org\\other',
    'https://localhost',
    'https://local.lan',
    'https://metadata.google.internal',
    'https://cluster.local',
    'https://127.0.0.1',
    'https://2130706433',
    'https://0177.0.0.1',
    'https://0x7f.1',
    'https://[::ffff:127.0.0.1]',
    'https://[::1]',
    'https://1.2.3.4',
    'https://%77eather.example.org',
  ])
    expect(() => remoteTarget(endpoint)).toThrow('invalid');
  for (const value of ['a\r\nx: b', 'Bearer abc', 'a '.repeat(3000), '']) {
    expect(() => remoteTarget('https://weather.example.org', value)).toThrow(
      'invalid',
    );
  }
});

it('excludes non-global, special-purpose, metadata, translated and scoped addresses', () => {
  for (const ip of [
    '0.0.0.0',
    '127.1.2.3',
    '10.0.0.1',
    '100.64.0.1',
    '100.100.100.200',
    '169.254.169.254',
    '168.63.129.16',
    '172.31.255.255',
    '192.0.0.9',
    '192.168.0.1',
    '192.0.2.2',
    '192.88.99.2',
    '198.19.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '239.1.1.1',
    '255.255.255.255',
    '::',
    '::1',
    '2::1',
    '300::1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:a00:1',
    '::ffff:8.8.8.8',
    '64:ff9b::1',
    '2001::100',
    '2001:2::1',
    '2001:db8::1',
    '2002:7f00:1::',
    '3fff::1',
    '2600::1%lo0',
    'not-an-address',
  ])
    expect(isPublicAddress(ip), ip).toBe(false);
  expect(isPublicAddress('93.184.216.34')).toBe(true);
  expect(isPublicAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);
});

function dns() {
  const cname = vi
    .spyOn(Resolver.prototype, 'resolveCname')
    .mockResolvedValue([]);
  const v4 = vi
    .spyOn(Resolver.prototype, 'resolve4')
    .mockResolvedValue(['93.184.216.34']);
  const v6 = vi.spyOn(Resolver.prototype, 'resolve6').mockResolvedValue([]);
  return { cname, v4, v6 };
}

it('follows only vetted absolute aliases and accepts an absent address family', async () => {
  const { cname, v4, v6 } = dns();
  cname.mockResolvedValueOnce(['CLOCK.example.org.']);
  v6.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENODATA' }));
  await expect(resolvePublicAddresses(hostname, signal)).resolves.toEqual([
    '93.184.216.34',
  ]);
  expect(cname.mock.calls).toEqual([[hostname + '.'], ['clock.example.org.']]);
  expect(v4).toHaveBeenCalledWith('clock.example.org.');
});

it('fails closed for loops, local names, partial DNS failures and any private answer', async () => {
  const { cname, v4, v6 } = dns();
  for (const aliases of [
    [hostname],
    ['host.local.'],
    ['a.example.org', 'b.example.org'],
  ]) {
    cname.mockResolvedValueOnce(aliases);
    await expect(resolvePublicAddresses(hostname, signal)).rejects.toThrow(
      'denied',
    );
  }
  expect(v4).not.toHaveBeenCalled();
  v4.mockResolvedValueOnce(['93.184.216.34', '127.0.0.1']);
  await expect(resolvePublicAddresses(hostname, signal)).rejects.toThrow(
    'denied',
  );
  v6.mockResolvedValueOnce(['fc00::1']);
  await expect(resolvePublicAddresses(hostname, signal)).rejects.toThrow(
    'denied',
  );
  v6.mockRejectedValueOnce(new Error('synthetic failure'));
  await expect(resolvePublicAddresses(hostname, signal)).rejects.toThrow(
    'unavailable',
  );
  v4.mockResolvedValueOnce([]);
  await expect(resolvePublicAddresses(hostname, signal)).rejects.toThrow(
    'denied',
  );
});

it('cancels only the in-flight resolver, ignoring late DNS answers', async () => {
  const { cname, v4 } = dns();
  const stopped = vi.spyOn(Resolver.prototype, 'cancel');
  const controller = new AbortController();
  cname.mockImplementationOnce(async () => {
    controller.abort();
    return [];
  });
  await expect(
    resolvePublicAddresses(hostname, controller.signal),
  ).rejects.toThrow();
  expect(stopped).toHaveBeenCalled();
  expect(v4).not.toHaveBeenCalled();
});
