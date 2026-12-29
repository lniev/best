import { Button } from "@best/ui/button";
import { Globe, Send } from "lucide-react";
import { useEffect, useId, useState, type RefObject } from "react";
import type { Confirmation } from "../_lib/chat-approvals";
import ui from "./chat-tools.module.css";

function Countdown({ expiresAt }: { expiresAt: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
  return <span role="timer">最多 {seconds} 秒</span>;
}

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
  const { preview, decide } = confirmation;
  const { service, name, origin, modelName, source, expiresAt } = preview;
  const release = preview.phase === "release";
  const title = useId();
  // A rapid second tap on the same coordinates must not accept a new phase.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 450);
    return () => clearTimeout(timer);
  }, []);
  return (
    <section aria-labelledby={title} className={ui.confirm}>
      <div className={ui.top}>
        {release ? (
          <Send aria-hidden size={16} />
        ) : (
          <Globe aria-hidden size={17} />
        )}
        <h2 id={title} role="status">
          {release ? "允许将结果发给模型？" : "允许调用远程工具？"}
        </h2>
        <Countdown expiresAt={expiresAt} />
      </div>
      <div
        ref={details}
        className={ui.body}
        tabIndex={0}
        role="region"
        aria-label="本次授权详情"
      >
        <p>
          <strong>
            <bdi>{service}</bdi> · <bdi>{name}</bdi>
          </strong>
          {" · "}
          {source.kind === "plugin" ? (
            <>
              插件 · <bdi>{confirmation.pluginName}</bdi>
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
      </div>
      <div
        className={ui.actions}
        onKeyDown={(event) => {
          if (
            event.repeat ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229
          )
            event.preventDefault();
        }}
      >
        <Button type="button" variant="ghost" onClick={onStop}>
          停止生成
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={(event) => {
            if (event.detail < 2) decide("deny");
          }}
        >
          拒绝
        </Button>
        <Button
          type="button"
          disabled={!ready}
          onClick={(event) => {
            if (event.detail < 2) decide("allow");
          }}
        >
          {release ? "仅外发这次结果" : "仅允许本次调用"}
        </Button>
      </div>
    </section>
  );
}
