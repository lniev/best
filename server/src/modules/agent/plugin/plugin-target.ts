import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  ErrorCode,
  parsePluginBinding,
  type PluginBinding,
} from '@best/contracts';
import type { Request } from 'express';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { isPublicAddress } from '../mcp/remote/addresses.js';

function denied(): never {
  throw new BusinessException(ErrorCode.FORBIDDEN);
}

// A proxy can hide the original host. Configure every Best alias and shared
// credential domain explicitly, in addition to these request-local exclusions.
export function protectedDomains(request: Request) {
  const domains = [
    request.hostname,
    URL.parse(request.headers.origin ?? '')?.hostname,
    URL.parse(request.headers.referer ?? '')?.hostname,
  ].filter((host): host is string => !!host && !host.startsWith('['));
  const configured = process.env.PLUGIN_PROTECTED_DOMAINS?.trim();
  if (configured) domains.push(...configured.split(','));
  return domains.map((host) => host.trim().toLowerCase().replace(/\.$/, ''));
}

function checkHost(host: string, domains: string[]) {
  if (
    parsePluginBinding('https://' + host)?.origin !== 'https://' + host ||
    domains.some(
      (domain) =>
        domain.length > 253 ||
        domain
          .split('.')
          .some(
            (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
          ) ||
        host === domain ||
        host.endsWith('.' + domain),
    )
  )
    denied();
}

export function checkedBinding(url: string, domains: string[]) {
  const binding = parsePluginBinding(url);
  if (!binding) throw new BusinessException(ErrorCode.INVALID_PARAMS);
  checkHost(new URL(binding.origin).hostname, domains);
  return binding;
}

async function records(query: Promise<string[]>) {
  try {
    return await query;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENODATA')
      return [];
    denied();
  }
}

// DNS is a veto at open time, never a fetch, a network grant or a prediction
// of the address a separate browser will use. Recheck every alias as well.
export async function checkPluginDns(
  binding: PluginBinding,
  domains: string[],
  lifetime: AbortSignal,
) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5000)]);
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const stop = () => resolver.cancel();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const seen = new Set<string>();
    let host = new URL(binding.origin).hostname;
    while (!seen.has(host) && seen.size < 8) {
      signal.throwIfAborted();
      checkHost(host, domains);
      seen.add(host);
      const absolute = host + '.';
      const aliases = await records(resolver.resolveCname(absolute));
      signal.throwIfAborted();
      if (aliases.length > 1) denied();
      if (aliases.length === 1) {
        host = aliases[0].toLowerCase().replace(/\.$/, '');
        continue;
      }
      const [v4, v6] = await Promise.all([
        records(resolver.resolve4(absolute)),
        records(resolver.resolve6(absolute)),
      ]);
      signal.throwIfAborted();
      const count = v4.length + v6.length;
      if (
        count < 1 ||
        count > 64 ||
        !v4.every((ip) => isIP(ip) === 4 && isPublicAddress(ip)) ||
        !v6.every((ip) => isIP(ip) === 6 && isPublicAddress(ip))
      )
        denied();
      return;
    }
    denied();
  } catch {
    denied();
  } finally {
    signal.removeEventListener('abort', stop);
    resolver.cancel();
  }
}
