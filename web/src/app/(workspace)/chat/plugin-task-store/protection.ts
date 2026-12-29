import type { AuthClient } from "@best/auth-client";
import { z } from "zod";

export type Login = NonNullable<
  Awaited<ReturnType<NonNullable<AuthClient["getSessionScope"]>>>
>;

export function unavailable(): never {
  throw new Error("当前无法安全访问本机任务，请重新验证登录状态");
}

export function check(condition: unknown): asserts condition {
  if (!condition) unavailable();
}

const encode = (text: string) => new TextEncoder().encode(text);
const packet = z.strictObject({
  iv: z.instanceof(Uint8Array).refine((data) => data.byteLength === 12),
  body: z
    .instanceof(ArrayBuffer)
    .refine((data) => data.byteLength <= 2_000_000),
});

// Keys live only in this login's trusted host. The device nonce is local
// to this browser and login and never accompanies an API request.
export async function protection(login: Login, device: string) {
  const params = (purpose: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt: encode(device),
    info: encode("best:web:tasks:v1:" + purpose),
  });
  const aes = (purpose: string) =>
    crypto.subtle.deriveKey(
      params(purpose),
      login.key,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  const [disk, bus, mac] = await Promise.all([
    aes("storage"),
    aes("channel"),
    crypto.subtle.deriveKey(
      params("tag"),
      login.key,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign"],
    ),
  ]);

  function cipher(key: CryptoKey) {
    return {
      async seal(name: string, value: unknown) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const body = await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: encode(name) },
          key,
          encode(JSON.stringify(value)),
        );
        return { iv, body };
      },
      async open(name: string, data: unknown): Promise<unknown> {
        const { iv, body } = packet.parse(data);
        const clear = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: new Uint8Array(iv),
            additionalData: encode(name),
          },
          key,
          body,
        );
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(clear),
        );
      },
    };
  }

  return {
    disk: cipher(disk),
    bus: cipher(bus),
    async tag(value: string) {
      const bytes = await crypto.subtle.sign("HMAC", mac, encode(value));
      return Array.from(new Uint8Array(bytes), (n) =>
        n.toString(16).padStart(2, "0"),
      ).join("");
    },
  };
}

export type Protection = Awaited<ReturnType<typeof protection>>;
