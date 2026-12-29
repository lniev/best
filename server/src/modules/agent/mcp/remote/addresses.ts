import { Resolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { McpClientError } from '@best/mcp-client';
import { publicHost } from './target.js';

const blocked = new BlockList();
for (const range of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.31.196.0/24',
  '192.52.193.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '192.175.48.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
  // Azure platform virtual IP, including its internal DNS service.
  '168.63.129.16/32',
  // Protocol assignments, documentation, 6to4 and AS112.
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '2620:4f:8000::/48',
  '3fff::/20',
]) {
  const [network, prefix] = range.split('/');
  blocked.addSubnet(
    network,
    Number(prefix),
    isIP(network) === 4 ? 'ipv4' : 'ipv6',
  );
}

export function isPublicAddress(address: string) {
  if (address.includes('%')) return false;
  if (isIP(address) === 4) return !blocked.check(address, 'ipv4');
  // Global unicast 2000::/3 only. This also excludes mapped IPv4, well-known
  // NAT64 prefixes, unique local, link-local, multicast and loopback addresses.
  return (
    isIP(address) === 6 &&
    /^[23][a-f0-9]{3}:/i.test(address) &&
    !blocked.check(address, 'ipv6')
  );
}

function records(query: Promise<string[]>) {
  return query.catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENODATA')
      return [];
    throw new McpClientError('unavailable');
  });
}

// Use a request-local resolver so cancelling one user cannot cancel another.
// Absolute names avoid resolver search suffixes. Never ask the socket to look
// up the hostname again. A partial or conflicting DNS answer fails closed.
export async function resolvePublicAddresses(
  hostname: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const stop = () => resolver.cancel();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const visited = new Set<string>();
    let name = hostname;
    while (publicHost(name) && !visited.has(name) && visited.size < 8) {
      visited.add(name);
      const absolute = name + '.';
      const aliases = await records(resolver.resolveCname(absolute));
      signal.throwIfAborted();
      if (aliases.length > 1) break;
      if (aliases.length === 1) {
        name = aliases[0].toLowerCase().replace(/\.$/, '');
        continue;
      }
      const [v4, v6] = await Promise.all([
        records(resolver.resolve4(absolute)),
        records(resolver.resolve6(absolute)),
      ]);
      signal.throwIfAborted();
      const addresses = [...v4, ...v6];
      if (
        !addresses.length ||
        addresses.length > 64 ||
        !v4.every((ip) => isIP(ip) === 4) ||
        !v6.every((ip) => isIP(ip) === 6) ||
        !addresses.every(isPublicAddress)
      )
        break;
      return addresses;
    }
    throw new McpClientError('denied');
  } finally {
    signal.removeEventListener('abort', stop);
    resolver.cancel();
  }
}
