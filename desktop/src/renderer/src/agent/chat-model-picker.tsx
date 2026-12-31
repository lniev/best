import { canStart } from "./engine-options";
import { createContext, useContext } from "react";
import type { LocalAgentInfo, LocalSnapshot } from "@best/desktop-sdk";
import type { createAgentClient } from "./client";
import type { ModelOptions } from "./model-options";
import type { ModelLabels } from "./model-labels";
import { ModelPicker, type ModelChoice } from "./model-picker";

type Client = ReturnType<typeof createAgentClient>;

export const ModelCatalog = createContext<{
  send: Client["send"];
  reads: ReturnType<Client["snapshot"]>["modelReads"];
  listing: boolean;
  labels?: ModelLabels;
  snapshot: LocalSnapshot;
} | null>(null);

export function useModelLabels() {
  return useContext(ModelCatalog)?.labels;
}

type Props = {
  side?: boolean;
  agent?: LocalAgentInfo;
  models: ModelChoice[];
  model?: ModelChoice;
  displayName?: string;
  disabled: boolean;
  options: ModelOptions;
  configure(next: ModelOptions): void;
  choose(id: string): void;
  chooseAgent?(id: LocalAgentInfo["id"], modelId?: string): void;
};

export function ChatModelPicker({
  agent,
  side,
  models,
  model,
  displayName,
  disabled,
  options,
  configure,
  choose,
  chooseAgent,
}: Props) {
  const host = useContext(ModelCatalog);
  if (!host || !agent || agent.id === "best-local") return null;
  const { snapshot, reads, listing, send } = host;
  const available = snapshot.agents.filter(canStart);

  const manualBusy =
    !agent.autoListModels &&
    snapshot.tasks.some(
      (t) => t.status === "running" || t.status === "waiting",
    );
  // Only explicit refreshes need a visible progress indicator.
  const refreshing = listing || reads?.get(agent.id)?.automatic === false;
  const forModel =
    agent.id === "kimi" && model && model.id !== "default" && agent.modelsLoaded
      ? model.id
      : undefined;
  const checkingEffort = !!forModel && !!reads?.has(agent.id + "/" + forModel);
  // Keep switching reachable when the current Agent is disabled/retired and
  // only one other Agent is available; the running Agent heads the rail so it
  // can be restored from there.
  const agents = canStart(agent)
    ? available
    : [agent, ...available.filter((row) => row.id !== agent.id)];

  function discover(row?: ModelChoice, owner = agent) {
    if (
      !owner ||
      disabled ||
      (!owner.autoListModels &&
        snapshot.tasks.some(
          (task) => task.status === "running" || task.status === "waiting",
        )) ||
      owner.id !== "kimi" ||
      !owner.modelsLoaded ||
      !row ||
      row.id === "default" ||
      row.efforts !== undefined
    )
      return;
    void send({
      op: "models",
      agentId: owner.id,
      forModel: row.id,
      ...(owner.autoListModels && { automatic: true as const }),
    });
  }

  return (
    <ModelPicker
      side={side}
      agentName={agent.name}
      agentId={agent.id}
      models={models}
      model={model}
      displayName={displayName}
      agents={agents}
      chooseAgent={
        chooseAgent &&
        ((id, modelId) => {
          const owner = available.find((row) => row.id === id);
          if (!owner) return;
          chooseAgent(id, modelId);
          const next = modelId ?? owner.defaultModelId;
          if (owner.autoListModels || modelId)
            discover(
              owner.models.find((row) => row.id === next),
              owner,
            );
        })
      }
      disabled={disabled}
      canRefresh={!!agent.canListModels}
      refreshing={refreshing}
      refreshDisabled={manualBusy}
      refresh={() => void send({ op: "models", agentId: agent.id, forModel })}
      checkingEffort={checkingEffort}
      effort={options.effort}
      fast={options.fast}
      configure={configure}
      choose={(id) => {
        configure({});
        choose(id);
        discover(models.find((row) => row.id === id));
      }}
      onOpen={() => {
        if (agent.autoListModels) discover(model);
      }}
    />
  );
}
