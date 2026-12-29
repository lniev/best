"use client";
import { useCallback } from "react";
import { automationDeviceReplySchema, type AutomationDeviceCommand } from "@best/contracts";
import { useWorkspaceApi } from "../../api";

export function useAutomationDeviceApi() {
  const { api } = useWorkspaceApi();
  return useCallback(
    async (body: AutomationDeviceCommand, signal?: AbortSignal) => {
      const reply = await api.runAutomationDevice(body, {
        baseUrl: window.location.origin,
        signal,
        replay: false,
      });
      return automationDeviceReplySchema.parse(reply).lease;
    },
    [api],
  );
}
