import { modelProviderSchema, type ModelProvider } from '@best/contracts';
import { z } from 'zod';

const providerConfig = z.strictObject({
  id: z.string(),
  name: z.string(),
  baseUrl: z.string(),
  apiKey: z.string().optional(),
});

type ProviderConfig = z.infer<typeof providerConfig>;

function additionalProviders(): ProviderConfig[] {
  const raw = process.env.MODEL_PROVIDERS_JSON;
  if (!raw) return [];
  try {
    const result = z.array(providerConfig).safeParse(JSON.parse(raw));
    return result.success ? result.data : [];
  } catch {
    // JSON syntax errors can include fragments of the secret configuration.
    return [];
  }
}

function publicBaseUrl(value: string): string | undefined {
  if (value.includes('\\') || /^https?:\/\/\//i.test(value)) return;
  if (!modelProviderSchema.shape.baseUrl.safeParse(value).success) return;
  const url = new URL(value);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) return;
  return url.href.replace(/\/+$/, '');
}

export function loadProviders() {
  const providers = new Map<string, { info: ModelProvider; apiKey?: string }>();
  const deepseek = {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl:
      process.env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com',
    apiKey: process.env.DEEPSEEK_API_KEY,
  };
  const configs = [deepseek, ...additionalProviders()];
  const secrets = new Set(
    configs.map(({ apiKey }) => apiKey?.trim()).filter(Boolean),
  );
  const seen = new Set<string>();
  for (const config of configs) {
    const { id, name } = config;
    // Never let an extra entry replace DeepSeek or claim an ambiguous ID.
    if (seen.has(id)) {
      if (id !== deepseek.id) providers.delete(id);
      continue;
    }
    seen.add(id);
    const baseUrl = publicBaseUrl(config.baseUrl);
    if (!baseUrl) continue;
    // Do not publish a credential accidentally pasted into public metadata.
    const publicFields = [id, name.trim(), ...baseUrl.split('/')];
    if (publicFields.some((field) => secrets.has(field))) {
      continue;
    }
    const key = config.apiKey?.trim();
    const apiKey = key && /^[\x21-\x7e]+$/.test(key) ? key : undefined;
    const info = modelProviderSchema.safeParse({
      id,
      name,
      protocol: 'openai-compatible',
      baseUrl,
      configured: !!apiKey,
    });
    if (info.success) providers.set(id, { info: info.data, apiKey });
  }
  return providers;
}
