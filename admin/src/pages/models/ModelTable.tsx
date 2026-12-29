import { CheckCircleOutlined, CloseCircleOutlined, RobotOutlined } from '@ant-design/icons'
import type { AiModel } from '@best/contracts'
import { Button, Switch, Tag, Tooltip } from 'antd'
import type { ModelsViewProps } from './ModelsView'
import type { Confirmation } from './ModelConfirmation'

interface ModelTableProps extends Pick<ModelsViewProps, 'models' | 'providers'> {
  busy: boolean
  enabling?: string
  onEdit: (model: AiModel) => void
  onEnable: (model: AiModel) => void
  onConfirm: (confirmation: Confirmation) => void
}

const testTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })

export function TestResult({ model }: { model: AiModel }) {
  const passed = model.lastTestStatus === 'passed'
  return (
    <>
      {model.lastTestStatus === 'untested' ? '未测试' : (
        <span className={passed ? 'models-pass' : 'models-fail'}>
          {passed ? <CheckCircleOutlined /> : <CloseCircleOutlined />} {passed ? '通过' : '失败'}
        </span>
      )}
      {model.lastTestLatencyMs !== null && <> · {model.lastTestLatencyMs} ms</>}
      {model.lastTestAt && (
        <time dateTime={model.lastTestAt}>{testTime.format(new Date(model.lastTestAt))}</time>
      )}
      {model.lastTestStatus === 'failed' && model.lastTestError && (
        <div className="models-fail">{model.lastTestError}</div>
      )}
    </>
  )
}

export default function ModelTable({
  models, providers, busy, enabling, onEdit, onEnable, onConfirm,
}: ModelTableProps) {
  const providerNames = new Map(providers.map(provider => [provider.id, provider.name]))
  return (
    <table className="models-table" aria-label="模型列表">
      <thead>
        <tr>
          <th scope="col">模型名称 / ID</th>
          <th scope="col">服务商</th>
          <th scope="col">可用范围</th>
          <th scope="col">最近测试</th>
          <th scope="col">启用</th>
          <th scope="col">操作</th>
        </tr>
      </thead>
      <tbody>
        {models.map(model => {
          const passed = model.lastTestStatus === 'passed'
          const reason = model.isDefault
            ? '请先将其他模型设为默认'
            : !model.enabled && !passed ? '测试通过后才能启用' : undefined
          return (
            <tr key={model.id}>
              <th scope="row">
                <div className="models-identity">
                  <RobotOutlined aria-hidden="true" />
                  <div>
                    <button type="button" disabled={busy} onClick={() => onEdit(model)}>{model.name}</button>
                    {model.isDefault && <Tag color="blue" variant="filled">默认</Tag>}
                    {model.isTranslationDefault && <Tag color="cyan" variant="filled">翻译</Tag>}
                    <code>{model.modelKey}</code>
                    {model.maxOutputTokens !== null && <small>最大输出 {model.maxOutputTokens} Token</small>}
                  </div>
                </div>
              </th>
              <td data-label="服务商">{providerNames.get(model.providerId) ?? model.providerId}</td>
              <td data-label="可用范围">
                {model.scope === 'all' ? '全部用户' : `指定用户 (${model.users.length})`}
              </td>
              <td data-label="最近测试"><div><TestResult model={model} /></div></td>
              <td data-label="启用">
                <Tooltip title={reason}>
                  <span>
                    <Switch
                      aria-label={`启用 ${model.name}${reason ? '，' + reason : ''}`}
                      checked={model.enabled}
                      loading={enabling === model.id}
                      disabled={busy || !!reason}
                      onChange={checked => checked ? onEnable(model) : onConfirm({ action: 'disable', model })}
                    />
                  </span>
                </Tooltip>
              </td>
              <td>
                <div className="models-actions">
                  <Button type="link" disabled={busy} onClick={() => onConfirm({ action: 'test', model })}>测试</Button>
                  <Button type="link" disabled={busy} onClick={() => onEdit(model)}>编辑</Button>
                  <Button
                    type="link"
                    disabled={busy || model.isDefault || !model.enabled || !passed}
                    onClick={() => onConfirm({ action: 'default', model })}
                  >
                    设为默认
                  </Button>
                </div>
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
