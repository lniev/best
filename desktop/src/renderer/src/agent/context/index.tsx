import type {
  LocalAgentBridge,
  LocalContext,
  LocalProject,
} from "@best/desktop-sdk";
import {
  useFileIntake,
  ContextChips,
  attachmentIssue,
  label,
  usePicker,
  type PickerOptions,
} from "@best/workspace/context";
import { linkedFolders, sameReference } from "./attachments";

type Props = PickerOptions & {
  bridge: LocalAgentBridge;
  project?: LocalProject;
  projects?: readonly LocalProject[];
  items: LocalContext[];
  change(items: LocalContext[]): void;
  images: boolean;
};
export function usePromptContext(props: Props) {
  const { owner, bridge, project, items, images, change, field } = props;
  const disabled = props.disabled || !project?.authorized || !owner;
  const projectId = project?.id;
  const { pending, pickFiles, dropProps, onPaste, beforeInput, warn } =
    useFileIntake({
      owner,
      projectId,
      images,
      disabled,
      items,
      field,
      append: (added) => change([...items, ...added]),
    });
  function add(item: LocalContext) {
    if (disabled) return false;
    if (items.some(entry => sameReference(entry, item))) {
      warn("已引用 " + label(item));
      return true;
    }
    const next = [...items, item];
    const issue = attachmentIssue(next, images);
    if (issue) {
      warn(issue);
      return false;
    }
    change(next);
    warn("");
    return true;
  }
  const picker = usePicker({ ...props, disabled }, projectId, add);
  const linked = linkedFolders(project, props.projects);
  function remove(index: number) {
    change(items.filter((_, i) => i !== index));
    warn("");
  }

  return {
    add,
    pending,
    pickFiles,
    dropProps,
    onKeyDown: picker.onKeyDown,
    textareaProps: { ...picker.textareaProps, onPaste },
    beforeInput: (
      <>
        {picker.menu}
        {project?.authorized && items.length > 0 && (
          <ContextChips
            key={owner}
            bridge={bridge}
            projectId={project.id}
            items={items}
            linkedFolders={linked}
            disabled={disabled}
            remove={remove}
          />
        )}
        {beforeInput}
      </>
    ),
  };
}
