import { TranslationOutlined } from '@ant-design/icons'
import type { AiModel, ModelProvider } from '@best/contracts'
import { Select, Tag } from 'antd'
import type { ModelsViewProps } from './ModelsView'

interface TranslationProps extends Pick<ModelsViewProps, 'models' | 'providers'> {
  current?: AiModel
  busy: boolean
  onChoose: (model: AiModel) => void
}

function blocked(model: AiModel) {
  if (model.isTranslationDefault) return '当前翻译模型'
  if (!model.enabled) return '已停用'
  if (model.lastTestStatus !== 'passed') return '需先通过测试'
}

function unavailable(model?: AiModel, provider?: ModelProvider) {
  if (!model) return '未设置'
  if (!model.enabled) return '已停用'
  if (!provider) return '缺少服务商连接'
  if (!provider.configured) return '服务商未配置凭据'
}

export default function TranslationModel({ current, models, providers, busy, onChoose }: TranslationProps) {
  const connections = new Map(providers.map(provider => [provider.id, provider]))
  const provider = current && connections.get(current.providerId)
  const issue = unavailable(current, provider)
  const options = models.map(model => {
    const reason = blocked(model)
    const connection = connections.get(model.providerId)?.name ?? model.providerId
    return {
      value: model.id,
      label: `${model.name} · ${connection} · ${model.modelKey}`,
      disabled: !!reason,
      name: model.name,
      detail: `${connection} · ${model.modelKey}`,
      reason,
    }
  })

  return (
    <section className="models-translation" aria-label="翻译模型">
      <TranslationOutlined aria-hidden="true" />
      <div aria-live="polite">
        <div className="models-translation-title">
          翻译模型
          {current && (
            <strong title={`${provider?.name ?? current.providerId} · ${current.modelKey}`}>
              {current.name}
            </strong>
          )}
          <Tag color={issue ? 'warning' : 'success'} variant="filled">{issue ?? '已启用'}</Tag>
        </div>
        <p>
          {issue
            ? '摘要翻译暂不可用，系统不会自动切换到其他模型。'
            : '用于翻译公开思考摘要，仅对有权限的用户开放。切换不影响会话模型。'}
        </p>
      </div>
      <Select
        aria-label="切换翻译模型"
        placeholder={current ? '切换翻译模型' : '选择翻译模型'}
        classNames={{ placeholder: 'models-translation-placeholder' }}
        disabled={busy || !models.length}
        value={null}
        options={options}
        showSearch={{ optionFilterProp: 'label' }}
        optionRender={({ data }) => (
          <div className="models-translation-option">
            {data.name}{data.reason && <span> · {data.reason}</span>}
            <small>{data.detail}</small>
          </div>
        )}
        onChange={id => {
          const model = models.find(item => item.id === id)
          if (!busy && model && !blocked(model)) onChoose(model)
        }}
      />
    </section>
  )
}
