import { Button } from "@best/ui/button";
import { useEffect, useState, type RefObject } from "react";
import type { Confirmation } from "../_lib/chat-approvals";
import { ApprovalCard } from "../../_components/approval-card";

// Keep invisible formatting characters explicit and JSON reversible.
function display(value: object) {
  return JSON.stringify(value, null, 2).replace(
    /[\p{Cf}\p{Zl}\p{Zp}]/gu,
    (text) =>
      text
        .split("")
        .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
        .join(""),
  );
}

export function ChatConfirmation({
  confirmation,
  details,
  onStop,
}: {
  confirmation: Confirmation;
  details: RefObject<HTMLDivElement | null>;
  onStop: () => void;
}) {
  return <ToolApproval key={confirmation.preview.approvalId} {...confirmation} details={details} onStop={onStop} />;
}

type Request = Pick<Confirmation["preview"], "service" | "name" | "origin" | "modelName" | "source" | "expiresAt"> &
  ({ phase: "invoke"; arguments: object; hasCredential: boolean } | { phase: "release"; output: object });

export function ToolApproval({ preview, pluginName, decide, details, onStop }: {
  preview: Request;
  pluginName?: string;
  decide: Confirmation["decide"];
  details?: RefObject<HTMLDivElement | null>;
  onStop(): void;
}) {
  const { service, name, origin, modelName, source, expiresAt } = preview;
  const release = preview.phase === "release";
  // A rapid second tap on the same coordinates must not accept a new phase.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 450);
    return () => clearTimeout(timer);
  }, []);
  const deadline = Date.parse(expiresAt);
  return (
    <ApprovalCard
      kind={release ? "release" : "invoke"}
      title={release ? "允许将结果发给模型？" : "允许调用远程工具？"}
      detailsRef={details}
      expiresAt={deadline}
      actions={expired => (
        <>
          <Button type="button" variant="ghost" onClick={onStop}>停止生成</Button>
          <Button type="button" variant="outline" disabled={expired} onClick={event => {
            if (event.detail < 2 && deadline > Date.now()) decide("deny");
          }}>拒绝</Button>
          <Button type="button" disabled={!ready || expired} onClick={event => {
            if (event.detail < 2 && ready && deadline > Date.now()) decide("allow");
          }}>
            {release ? "仅外发这次结果" : "仅允许本次调用"}
          </Button>
        </>
      )}
    >
      <p>
        <strong>
          <bdi>{service}</bdi> · <bdi>{name}</bdi>
        </strong>
        {" · "}
        {source.kind === "plugin" ? (
          <>
            插件 · <bdi>{pluginName}</bdi>
          </>
        ) : source.kind === "direct" ? (
          "个人工具 · 本轮选择"
        ) : (
          <>个人技能调用 · 版本 {source.skill.version}</>
        )}
      </p>
      {release ? (
        <p>
          工具服务 <bdi>{origin}</bdi>
          <br />
          以下结果将发给{" "}
          <strong>
            <bdi>{modelName}</bdi>
          </strong>
          ，用于本轮回答。
        </p>
      ) : (
        <p>
          以下参数将发往{" "}
          <strong>
            <bdi>{origin}</bdi>
          </strong>
          ，{preview.hasCredential ? "会附带该服务的凭据" : "不附带服务凭据"}
          。
        </p>
      )}
      <pre dir="ltr">
        {display(release ? preview.output : preview.arguments)}
      </pre>
    </ApprovalCard>
  );
}
