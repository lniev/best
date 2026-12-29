import {
  aiModelListSchema,
  aiModelSchema,
  createAiModelSchema,
  modelParamsSchema,
  modelProviderListSchema,
  modelUserPageSchema,
  modelUserQuerySchema,
  setAiModelEnabledSchema,
  updateAiModelSchema,
  type AiModel,
} from '@best/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import {
  createAiModel,
  listAiModels,
  listModelProviders,
  listModelUsers,
  setAiModelEnabled,
  setDefaultAiModel,
  setTranslationAiModel,
  testAiModel,
  updateAiModel,
} from '@/api/generated'
import ModelsView, { type ModelsViewProps } from './ModelsView'
import { modelDataKey, useModelRequests } from './useModelRequests'

type ModelWrite = (options: { signal: AbortSignal; replay: false }) => Promise<AiModel>

// 恢复前台或网络时由权限查询先复核，不并发预取管理数据。
const listOptions = {
  gcTime: 0,
  networkMode: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const

function modelId(id: string) {
  return modelParamsSchema.parse({ id }).id
}

function mergeModel(models: AiModel[], saved: AiModel) {
  const next = models.map(model => {
    if (model.id === saved.id) return saved
    const clearDefault = saved.isDefault && model.isDefault
    const clearTranslation = saved.isTranslationDefault && model.isTranslationDefault
    if (!clearDefault && !clearTranslation) return model
    return {
      ...model,
      ...(clearDefault && { isDefault: false }),
      ...(clearTranslation && { isTranslationDefault: false }),
    }
  })
  if (!next.includes(saved)) next.push(saved)
  return next
}

export default function ModelsPage({ userId, visit }: { userId: number; visit: string }) {
  const client = useQueryClient()
  const request = useModelRequests(userId, visit)
  const key = modelDataKey(userId, visit)
  const modelsKey = [...key, 'models']
  const models = useQuery({
    ...listOptions,
    queryKey: modelsKey,
    queryFn: ({ signal }) => request(async current =>
      aiModelListSchema.parse(await listAiModels({ signal: current })).list, { signal }),
  })
  const providers = useQuery({
    ...listOptions,
    queryKey: [...key, 'providers'],
    queryFn: ({ signal }) => request(async current =>
      modelProviderListSchema.parse(await listModelProviders({ signal: current })).list, { signal }),
  })
  const searchUsers = useCallback<ModelsViewProps['onSearchUsers']>((query, signal) =>
    request(async current =>
      modelUserPageSchema.parse(await listModelUsers(modelUserQuerySchema.parse(query), {
        signal: current,
      })), { signal }), [request])

  const { mutateAsync: write } = useMutation({
    mutationKey: key,
    gcTime: 0,
    retry: false,
    // 离线时立即失败，不把确认过的付费测试排到重连后执行。
    networkMode: 'always',
    mutationFn: (operation: ModelWrite) => request(
      async signal => aiModelSchema.parse(await operation({ signal, replay: false })),
      {
        onSaved(saved) {
          // 先呈现已提交的结果。后台回读失败只提示刷新，不能让表单误报保存失败。
          void client.cancelQueries({ queryKey: modelsKey })
          client.setQueryData<AiModel[]>(modelsKey, old => old && mergeModel(old, saved))
          void client.invalidateQueries({ queryKey: modelsKey })
        },
      },
    ),
  })

  return (
    <ModelsView
      models={models.data ?? []}
      providers={providers.data ?? []}
      loading={models.isFetching || providers.isFetching}
      error={models.isError || providers.isError ? '无法加载最新的模型或服务商信息，请重新加载。' : null}
      onRefresh={() => { void client.invalidateQueries({ queryKey: key }) }}
      onSearchUsers={searchUsers}
      onCreate={data => write(options => createAiModel(createAiModelSchema.parse(data), options))}
      onUpdate={(id, data) => write(options =>
        updateAiModel(modelId(id), updateAiModelSchema.parse(data), options))}
      onSetEnabled={(id, enabled) => write(options =>
        setAiModelEnabled(modelId(id), setAiModelEnabledSchema.parse({ enabled }), options))}
      onSetDefault={id => write(options => setDefaultAiModel(modelId(id), options))}
      onSetTranslation={id => write(options => setTranslationAiModel(modelId(id), options))}
      onTest={id => write(options => testAiModel(modelId(id), options))}
    />
  )
}
