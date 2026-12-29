import type {
  PluginSdkChallenge,
  PluginSdkEvent,
  PluginSdkResponse,
} from "@best/contracts";
import type { PluginRuntimeDocument } from "../plugin-runtime";

export type Link = {
  send(data: PluginSdkChallenge | PluginSdkResponse | PluginSdkEvent): void;
  listen(onRequest: (data: unknown) => void, onLost: () => void): () => void;
  close(): void;
};

export function pluginOfferTag(instanceId: string) {
  return "best-package:" + instanceId + ":offer";
}

// The caller still owns the one-shot frame, load, identity and lease checks.
export function readPluginOffer(
  runtime: PluginRuntimeDocument,
  source: Window | null,
  event: MessageEvent,
): MessagePort | null {
  if (
    !runtime.sdk ||
    !source ||
    !event.isTrusted ||
    event.origin !== "null" ||
    event.source !== source ||
    event.data !== pluginOfferTag(runtime.instanceId) ||
    event.ports.length !== 1
  )
    return null;
  return event.ports[0];
}

export function createPluginLink(port: MessagePort): Link {
  return {
    send: (frame) => port.postMessage(frame),
    listen(receive, lost) {
      const handle = (event: MessageEvent) => {
        if (event.ports.length) {
          for (const extra of event.ports) extra.close();
          lost();
        } else receive(event.data);
      };
      port.addEventListener("message", handle);
      port.addEventListener("messageerror", lost);
      port.addEventListener("close", lost);
      port.start();
      return () => {
        port.removeEventListener("message", handle);
        port.removeEventListener("messageerror", lost);
        port.removeEventListener("close", lost);
      };
    },
    close: () => port.close(),
  };
}
