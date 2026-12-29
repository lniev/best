import type { AiModel, ModelProvider } from '@best/contracts'
import { Alert, Button, Modal } from 'antd'
import { useEffect, useRef, useState, type ComponentRef } from 'react'
import { TestResult } from './ModelTable'
import type { ModelsViewProps } from './ModelsView'

export interface Confirmation {
  action: 'test' | 'disable' | 'default' | 'translation'
  model: AiModel
}

interface ConfirmationProps extends Pick<ModelsViewProps, 'onTest' | 'onSetDefault' | 'onSetTranslation' | 'onSetEnabled'> {
  confirmation: Confirmation
  current?: AiModel
  provider?: ModelProvider
  onClose: () => void
  onSuccess: (text: string) => void
}

const titles = {
  test: '测试模型连接',
  disable: '停用模型',
  default: '设置新会话的默认模型',
  translation: '设置平台翻译模型',
}
const labels = { test: '确认测试', disable: '确认停用', default: '确认设置', translation: '确认设置' }

export default function ModelConfirmation({
  confirmation: { action, model }, current, provider, onTest, onSetEnabled, onSetDefault, onSetTranslation,
  onClose, onSuccess,
}: ConfirmationProps) {
  const [open, setOpen] = useState(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<AiModel>()
  const submitted = useRef(false)
  const cancel = useRef<ComponentRef<typeof Button>>(null)

  useEffect(() => {
    if (result || error) cancel.current?.focus()
  }, [result, error])

  async function confirm() {
    if (submitted.current || !open) return
    submitted.current = true
    setPending(true)
    try {
      if (action === 'test') {
        setResult(await onTest(model.id))
        return
      }
      if (action === 'disable') {
        await onSetEnabled(model.id, false)
        onSuccess(model.isTranslationDefault
          ? '模型已停用，摘要翻译暂不可用'
          : '已停用模型，历史记录仍可查看')
      } else if (action === 'translation') {
        await onSetTranslation(model.id)
        onSuccess(`已将翻译模型设为「${model.name}」`)
      } else {
        await onSetDefault(model.id)
        onSuccess('已设置默认模型，已有会话保持不变')
      }
      setOpen(false)
    } catch (reason) {
      setError(reason instanceof Error && reason.message || '操作失败，请关闭后重试')
    } finally {
      setPending(false)
    }
  }

  return (
    <Modal
      open={open}
      title={titles[action]}
      centered
      mask={{ closable: false }}
      closable={!pending}
      keyboard={!pending}
      onCancel={() => setOpen(false)}
      afterOpenChange={visible => { if (visible) cancel.current?.focus() }}
      afterClose={onClose}
      footer={
        <>
          <Button ref={cancel} disabled={pending} onClick={() => setOpen(false)}>
            {result || error ? '关闭' : '取消'}
          </Button>
          {!result && !error && (
            <Button type="primary" danger={action === 'disable'} loading={pending} onClick={confirm}>
              {pending && action === 'test' ? '测试中' : labels[action]}
            </Button>
          )}
        </>
      }
    >
      <div className="models-confirm">
        <strong>{model.name} · {provider?.name ?? model.providerId}</strong>
        {result ? (
          <div role="status"><TestResult model={result} /></div>
        ) : action === 'test' ? (
          <p>将向服务商发送一次固定短句，可能产生费用。测试不包含用户聊天记录，也不会创建会话。</p>
        ) : action === 'disable' ? (
          <>
            <p>停用后，新会话将无法选择此模型，绑定此模型的已有会话只能查看历史。正在生成的回复可继续完成，重新启用后有权限的用户可继续对话。</p>
            {model.isTranslationDefault && (
              <Alert type="warning" showIcon title="这是平台翻译模型。停用后摘要翻译将不可用，直到重新启用或选择其他翻译模型。" />
            )}
          </>
        ) : action === 'translation' ? (
          <>
            <p>
              将翻译模型{current ? <>从「{current.name}」切换为</> : '设为'}「{model.name}」（<code>{model.modelKey}</code>）？
            </p>
            <p>仅影响后续的公开思考摘要翻译，不改变默认聊天模型或已有会话。</p>
            {model.scope === 'selected' && <p>仅限已获此模型授权的 {model.users.length} 名用户使用翻译。</p>}
            {current && current.providerId !== model.providerId && (
              <Alert type="warning" showIcon title="服务商将变更，待翻译的摘要会发送至新连接。" />
            )}
          </>
        ) : (
          <>
            <p>有权限的用户新建会话时会默认选择此模型，其他用户需手动选择。已有会话仍绑定原模型，正在生成的回复不受影响。</p>
            {current && <p>原默认模型「{current.name}」将保持启用。</p>}
            {current && current.providerId !== model.providerId && (
              <Alert type="warning" showIcon title="服务商将变更，使用新默认模型的会话内容会发送至新连接。" />
            )}
          </>
        )}
        {error && <Alert type="error" title={error} showIcon />}
      </div>
    </Modal>
  )
}
