import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { BookOpenText, Check } from "lucide-react";
import type { GuideSettings } from "@best/contracts";
import type { LocalAgentBridge, LocalProject, LocalSnapshot } from "@best/desktop-sdk";
import type { Command } from "@best/workspace/context";
import { saveGuideMode } from "../workbench/code-guide/use-learning";

type Mode = GuideSettings["auto"];
const labels = { new: "仅陌生内容", all: "每次改动", off: "关闭" };
const descriptions = {
  new: "优先讲解还没掌握的知识点",
  all: "完成开发后精选最多 3 个文件",
  off: "仍可使用 /guide 手动导读",
};
const modes: Mode[] = ["new", "all", "off"];
const pattern = /^\/auto-guide(?:\s+(on|new|all|off))?$/i;

// Register before auto-guide: the slash picker matches substrings.
export function manualGuideCommand(
  edit: Dispatch<SetStateAction<string>>,
  focus: () => void,
): Command {
  return {
    name: "guide",
    icon: BookOpenText,
    label: "代码导读",
    description: "带入代码导读提问，保留原草稿，确认后再发送",
    run: () => {
      edit((value) => "/guide " + value.replace(/^(?:\s*\/guide\s*)+/, "").trimStart());
      requestAnimationFrame(focus);
    },
  };
}

export function useAutoGuide(
  bridge: LocalAgentBridge | undefined,
  userId: LocalSnapshot["userId"],
  project: LocalProject | undefined,
) {
  const current = project?.guideSettings?.auto ?? "off";
  const scope = userId + ":" + project?.id;
  const pending = useRef(false);
  const [notice, show] = useState<{ scope: string; text: string }>();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => show(undefined), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  async function select(auto: Mode) {
    if (pending.current || !project?.authorized || !bridge?.guideLearning) return;
    pending.current = true;
    try {
      if (auto !== current) await saveGuideMode(bridge, userId, project, auto);
      show({ scope, text: auto === "off" ? "已关闭当前项目的自动导读" : "已开启当前项目的自动导读 · " + labels[auto] });
    } catch {
      show({ scope, text: "自动导读设置保存失败，请重试。" });
    } finally {
      pending.current = false;
    }
  }

  const toggle = () => select(current === "off" ? "new" : "off");
  const commands: Command[] = project?.authorized && bridge?.guideLearning ? [{
    name: "auto-guide",
    label: "自动导读",
    icon: BookOpenText,
    description: "当前项目 · " + (current === "off" ? "已关闭" : labels[current]),
    run: toggle,
    children: modes.map((mode) => ({
      name: mode,
      label: labels[mode],
      icon: current === mode ? Check : undefined,
      description: descriptions[mode],
      run: () => select(mode),
    })),
  }] : [];
  return {
    commands,
    notice: notice?.scope === scope ? notice.text : undefined,
    matches: (draft: string) => pattern.test(draft.trim()),
    submit(draft: string, edit: (value: string) => void) {
      const match = pattern.exec(draft.trim());
      if (!match) return false;
      if (!commands.length) {
        show({ scope, text: "自动导读暂不可用，请检查项目授权。" });
        return true;
      }
      edit("");
      const mode = match[1]?.toLowerCase();
      if (!mode) void toggle();
      else void select(mode === "all" || mode === "off" ? mode : "new");
      return true;
    },
  };
}
