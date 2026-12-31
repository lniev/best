import { Button } from "@best/ui/button";
import { CodeXml, MessageSquarePlus } from "lucide-react";
import { ManagementBadge } from "../management";
import css from "./architecture-parts.module.css";

export function EvidenceBadge({ verified }: { verified?: boolean }) {
  return (
    <ManagementBadge tone={verified ? "success" : "neutral"} data-verified={!!verified}>
      {verified ? "源码匹配" : "AI 推断"}
    </ManagementBadge>
  );
}

export function EvidenceLegend({ hint }: { hint?: string }) {
  return (
    <div className={css.legend} role="group" aria-label="图例">
      <span>源码匹配</span>
      <span>AI 推断</span>
      {hint && <small>{hint}</small>}
    </div>
  );
}

export function SourceActions({ onSource, onAsk }: { onSource?: () => void; onAsk(): void }) {
  return (
    <div className={css.actions}>
      <Button type="button" disabled={!onSource} onClick={onSource}>
        <CodeXml aria-hidden />查看源码
      </Button>
      <Button type="button" variant="outline" onClick={onAsk}>
        <MessageSquarePlus aria-hidden />追问 AI
      </Button>
    </div>
  );
}
