import type {
  PluginAppFields,
  PluginAppResult,
  PluginReadAt,
  PluginReadLink,
  PluginResources,
  PreparePluginAppRead,
} from "@best/contracts";

export type AppLogin = Readonly<{
  userId: number;
  sessionId: string;
  expiresAt: number;
}>;
export type AppTarget = Readonly<Omit<PluginResources, "files">>;
export type AppTool = Readonly<{
  link: PluginReadLink;
  connectionId: string;
  serviceId: string;
  service: string;
  name: string;
  origin: string;
  hasCredential: boolean;
}>;
export type AppSources = Readonly<{
  at: PluginReadAt;
  sidebarView: string | null;
  tools: readonly AppTool[];
  signal: AbortSignal;
  current(): boolean;
}>;
export type AppAction = "input" | "prepare" | "allow" | "deny";
export type AppPost = Readonly<{
  method: "POST";
  body: string;
  headers: Readonly<Record<string, string>>;
  credentials: "include" | "omit";
  cache: "no-store";
  redirect: "error";
  referrerPolicy: "no-referrer";
  signal: AbortSignal;
  keepalive: boolean;
}>;
export type AppPanel =
  | { kind: "input"; key: string; fields: PluginAppFields; expiresAt: string }
  | {
      kind: "approval";
      key: string;
      tool: AppTool;
      args: PreparePluginAppRead["args"];
      expiresAt: string;
    }
  | { kind: "result"; output: PluginAppResult["output"] };

// These capabilities stay in the first-party host, never in a plugin frame.
// A new login or credential generation must have a new login object.
export type AppHostOptions = Readonly<{
  target: AppTarget;
  signal: AbortSignal;
  login(): AppLogin | null;
  current(target: AppTarget): boolean;
  displayed(target: AppTarget): boolean;
  display(resources: PluginResources, signal: AbortSignal): Promise<boolean>;
  consume(action: AppAction, gesture: object): boolean;
  post(path: string, init: AppPost): Promise<Response>;
  present(panel: AppPanel): void;
  clear(): void;
}>;
export type PluginAppHost = Readonly<{
  signal: AbortSignal;
  open(): Promise<void>;
  input(sources: AppSources, tool: AppTool, gesture: object): Promise<void>;
  prepare(
    key: string,
    args: PreparePluginAppRead["args"],
    gesture: object,
  ): Promise<void>;
  decide(
    key: string,
    decision: "allow" | "deny",
    gesture: object,
  ): Promise<void>;
  close(): void;
}>;
