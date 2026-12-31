"use client";

import { useEffect, useState } from "react";
import type {
  AutomationBridge,
  AutomationDesktop,
  AutomationDeviceCommand,
  AutomationLease,
  AutomationResult,
  AutomationSpec,
} from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import {
  createDiskClient,
  nativeBridge,
} from "../../chat/_components/resource-space/native";
import { useAutomationDeviceApi } from "./device-api";

type DeviceCall = (
  body: AutomationDeviceCommand,
  signal?: AbortSignal,
) => Promise<AutomationLease | null>;

function bridge() {
  if (typeof window === "undefined") return;
  return (window as Window & { bestAutomations?: AutomationBridge })
    .bestAutomations;
}

// Called synchronously from the editor's submit event. Only this first IPC
// requires transient user activation. The receipt is bound once the server
// has assigned a subscription ID and committed the user's chosen settings.
export async function authorizeDesktopSpec(
  userId: string,
  spec: AutomationSpec,
) {
  const host = bridge();
  if (!host) throw new Error("请在绑定的桌面端保存本机订阅");
  const uid = Number(userId);
  const prepared = await host.request(uid, { op: "prepare", spec });
  if (prepared.op !== "prepare") throw new Error("未取得本机订阅授权");
  return async (subscriptionId: string) => {
    const saved = await host.request(uid, {
      op: "commit",
      subscriptionId,
      ticket: prepared.ticket,
    });
    if (saved.op !== "commit")
      throw new Error("订阅已保存，请在本机重新保存并授权");
  };
}

export function useAutomationDesktop(
  userId: string,
): AutomationDesktop | undefined {
  const [current, setCurrent] = useState<{
    owner: string;
    desktop: AutomationDesktop;
  }>();
  useEffect(() => {
    const host = bridge();
    if (!host) return;
    let live = true;
    let timeout: number;
    async function refresh() {
      try {
        const reply = await host!.request(Number(userId), { op: "list" });
        if (live && reply.op === "list") {
          setCurrent((old) =>
            old?.owner === userId &&
            JSON.stringify(old.desktop) === JSON.stringify(reply.desktop)
              ? old
              : { owner: userId, desktop: reply.desktop },
          );
        }
      } catch {
        if (live) setCurrent(undefined);
      } finally {
        if (live) timeout = window.setTimeout(refresh, 10000);
      }
    }
    void refresh();
    return () => {
      live = false;
      window.clearTimeout(timeout);
    };
  }, [userId]);
  return current?.owner === userId ? current.desktop : undefined;
}

async function archiveLocal(
  userId: string,
  lease: AutomationLease,
  output: AutomationResult,
  signal: AbortSignal,
) {
  const native = nativeBridge();
  if (!native) throw new Error("本机资料空间不可用");
  const disk = createDiskClient(native, userId);
  await disk.list(signal); // Includes the established first-use migration.
  signal.throwIfAborted();
  const day = new Intl.DateTimeFormat("sv-SE", {
    timeZone: lease.spec.timezone,
  }).format(new Date());
  const label =
    [...output.title.replace(/[^\p{L}\p{N} -]/gu, "").trim()]
      .slice(0, 35)
      .join("") || "订阅";
  const fileName = day + "-" + label + "-" + lease.id.slice(0, 8) + ".md";
  const text = "# " + output.title + "\n\n" + output.body;
  if (text.length > 32768) throw new Error("本机资料超出长度限制");
  const archived = await native.request(Number(userId), {
    op: "save",
    page: true,
    automation: { subscriptionId: lease.subscriptionId, day },
    attachment: { kind: "text", name: fileName, text },
  });
  if (archived.op !== "save") throw new Error("本机归档未完成");
  // Keep the user's home directory and storage root out of the cloud result.
  return {
    ...output,
    fileName: archived.item.name,
    localPath: archived.item.relative,
  };
}

function userMessage(error: unknown): string {
  const text =
    error instanceof Error ? error.message.replace(/^Error: /, "") : "";
  return text.length <= 160 &&
    /^[\u3400-\u9fff](?:[\u3400-\u9fff ，。、]|Everon|Agent|docs)+$/u.test(text)
    ? text
    : "本机任务未完成，请检查项目、Agent 和本机授权";
}

async function runOnce(
  host: AutomationBridge,
  call: DeviceCall,
  userId: string,
  signal: AbortSignal,
  valid: () => boolean,
) {
  const uid = Number(userId);
  const listed = await host.request(uid, { op: "list" });
  if (!valid() || listed.op !== "list") return false;
  const { deviceId } = listed.desktop;
  const lease = await call({ op: "claim", deviceId }, signal);
  if (!lease || !valid()) return false;
  const { id, token, spec } = lease;
  const receipt = { op: "finish", id, deviceId, token } as const;
  let result: AutomationDeviceCommand;
  try {
    if (spec.executor !== "desktop" || spec.deviceId !== deviceId)
      throw new Error("本机任务不属于当前设备");
    // Main verifies this lease independently and renews it while running.
    const reply = await host.request(uid, { op: "execute", id, token });
    if (!valid()) return false;
    if (reply.op !== "execute") throw new Error("本机订阅未完成");
    const output =
      spec.storage === "local"
        ? await archiveLocal(userId, lease, reply.output, signal)
        : reply.output;
    result = { ...receipt, output };
  } catch (error) {
    result = { ...receipt, error: userMessage(error) };
  }
  if (!valid()) return false;
  await call(result, signal);
  if (valid()) window.dispatchEvent(new Event("best:automation-finished"));
  return true;
}

export function DesktopRunner({ userId }: { userId: string }) {
  const { auth } = useWorkspaceApi();
  const call = useAutomationDeviceApi();
  useEffect(() => {
    const host = bridge();
    if (!host) return;
    const controller = new AbortController();
    const valid = () =>
      !controller.signal.aborted &&
      String(auth.getSnapshot().user?.id) === userId;
    let timer: number;
    let running = false;
    let requested = false;
    const schedule = (ms: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(poll, ms);
    };
    async function poll() {
      if (!valid() || running) return;
      running = true;
      requested = false;
      let delay = 12000;
      try {
        if (await runOnce(host!, call, userId, controller.signal, valid))
          delay = 500;
      } catch {
        // Do not retry a dispatched run. Failed deliveries are reconciled by
        // the server lease and the next poll requests a new pending task.
        delay = 30000;
      } finally {
        running = false;
        if (valid()) schedule(requested ? 0 : delay);
      }
    }
    const wake = () => {
      if (running) requested = true;
      else schedule(0);
    };
    wake();
    window.addEventListener("online", wake);
    window.addEventListener("best:automation-wake", wake);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("online", wake);
      window.removeEventListener("best:automation-wake", wake);
    };
  }, [auth, call, userId]);
  return null;
}
