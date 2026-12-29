import {
  parsePluginBinding,
  pluginInputSchema,
  type PluginInput,
  type PluginInstallation,
  type PluginCatalogItem,
  type PluginCatalogSnapshot,
} from "@best/contracts";

export function installationRef(item: PluginCatalogItem) {
  return { installationId: item.installationId, expectedVersion: item.version };
}

export function filterPlugins(list: PluginCatalogItem[], search: string) {
  const query = search.trim().toLowerCase();
  return list.filter(
    (item) =>
      item.name.toLowerCase().includes(query) ||
      ("binding" in item
        ? item.binding.url.toLowerCase().includes(query)
        : item.pluginId.toLowerCase().includes(query)),
  );
}

export function pluginDraft(item?: PluginInstallation): PluginInput {
  return {
    name: item?.name ?? "",
    url: item?.binding.url ?? "",
    icon: item?.icon ?? null,
  };
}

export function validatePlugin(
  draft: PluginInput,
  data: PluginCatalogSnapshot,
  item?: PluginInstallation,
) {
  const name = draft.name.trim();
  const binding = parsePluginBinding(draft.url);
  const errors: Partial<Record<keyof PluginInput, string>> = {};
  if (!pluginInputSchema.shape.name.safeParse(name).success)
    errors.name = "请输入 1 至 64 个字符，不能包含控制符或隐藏格式符。";
  if (!binding)
    errors.url =
      "请用 https:// 开头的公网域名和简单路径，不支持 IP、非标准端口、账号、参数、片段或转义字符。";
  else if (
    data.list.some(
      (other) =>
        "binding" in other &&
        other.installationId !== item?.installationId &&
        other.binding.url === binding.url,
    )
  )
    errors.url = "该网址已添加，请在目录中查找。";
  const input = pluginInputSchema.safeParse({
    ...draft,
    name,
    url: binding?.url,
  });
  return { errors, binding, input: errors.url ? undefined : input.data };
}
