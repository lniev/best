import { createAiModelSchema, updateAiModelSchema, type AiModel } from '@best/contracts'
import { Alert, Button, Drawer, Form, Input, Radio, Select, Space } from 'antd'
import { useRef, useState } from 'react'
import type { ModelsViewProps } from './ModelsView'
import UserPicker from './UserPicker'

interface ModelEditorProps extends Pick<ModelsViewProps,
  'models' | 'providers' | 'onCreate' | 'onUpdate' | 'onSearchUsers'> {
  model?: AiModel
  onClose: () => void
  onSaved: () => void
}

interface EditorFields extends Pick<AiModel, 'name' | 'providerId' | 'modelKey' | 'scope' | 'users'> {
  maxOutputTokens: string
}

const validation = {
  name: '请填写显示名称，最多 100 个字符',
  providerId: '请选择服务商连接',
  modelKey: '请填写模型 ID，最多 200 个字符，不能包含空白或控制字符',
  maxOutputTokens: '请填写 1 至 2147483647 的整数，或留空',
  scope: '请选择可用范围',
  users: '请至少选择一名用户',
}

export default function ModelEditor({
  model, models, providers, onCreate, onUpdate, onSearchUsers, onClose, onSaved,
}: ModelEditorProps) {
  const [form] = Form.useForm<EditorFields>()
  const scope = Form.useWatch('scope', form)
  const [open, setOpen] = useState(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const submitting = useRef(false)

  function invalid(field: keyof EditorFields, text = validation[field]) {
    form.setFields([{ name: field, errors: [text] }])
    form.scrollToField(field, { focus: true, block: 'center' })
  }

  async function save(values: EditorFields) {
    if (submitting.current || !open) return
    const { name, scope, users, modelKey, providerId } = values
    const tokens = values.maxOutputTokens.trim()
    if (tokens && !/^\d+$/.test(tokens)) return invalid('maxOutputTokens')

    const common = {
      name,
      maxOutputTokens: tokens ? Number(tokens) : null,
      scope,
      userIds: scope === 'selected' ? users.map(user => user.id) : [],
    }
    const parsed = model
      ? updateAiModelSchema.safeParse(common)
      : createAiModelSchema.safeParse({ ...common, modelKey, providerId })
    if (!parsed.success) {
      const field = parsed.error.issues[0].path[0]
      return invalid(field === 'userIds' ? 'users' : field as keyof EditorFields)
    }
    if (!model && models.some(item => item.providerId === providerId && item.modelKey === modelKey)) {
      return invalid('modelKey', '该连接下已配置这个模型 ID')
    }

    submitting.current = true
    setPending(true)
    setError('')
    try {
      if (model) await onUpdate(model.id, parsed.data)
      else await onCreate({ ...parsed.data, providerId, modelKey })
      onSaved()
      setOpen(false)
    } catch (reason) {
      submitting.current = false
      setError(reason instanceof Error ? reason.message : '保存失败，请重试')
      setPending(false)
    }
  }

  return (
    <Drawer
      open={open}
      title={model ? '编辑模型' : '添加模型'}
      size="min(100%, 480px)"
      mask={{ closable: false }}
      keyboard={!pending}
      closable={!pending}
      onClose={() => setOpen(false)}
      afterOpenChange={visible => visible ? form.focusField('name') : onClose()}
      footer={
        <div className="models-editor-footer">
          {error && <Alert type="error" title={error} showIcon />}
          <Space>
            <Button disabled={pending} onClick={() => setOpen(false)}>取消</Button>
            <Button type="primary" loading={pending} onClick={form.submit}>
              {model ? '保存修改' : '保存模型'}
            </Button>
          </Space>
        </div>
      }
    >
      <Form
        name="model-editor"
        form={form}
        layout="vertical"
        autoComplete="off"
        disabled={pending}
        initialValues={{
          name: model?.name ?? '',
          providerId: model?.providerId ?? providers[0]?.id,
          modelKey: model?.modelKey ?? '',
          maxOutputTokens: model?.maxOutputTokens?.toString() ?? '',
          scope: model?.scope ?? 'all',
          users: model?.users ?? [],
        }}
        onFinish={save}
        onValuesChange={changed => {
          const fields = Object.keys(changed) as (keyof EditorFields)[]
          form.setFields(fields.map(name => ({ name, errors: [] })))
          if (changed.scope === 'all') form.setFieldValue('users', [])
          setError('')
        }}
      >
        <Form.Item label="显示名称" name="name" required>
          <Input placeholder="例如：文档助手" />
        </Form.Item>
        <Form.Item label="服务商连接" name="providerId" required>
          <Select
            disabled={!!model || pending}
            options={providers.map(provider => ({
              value: provider.id,
              label: provider.configured ? provider.name : `${provider.name}（未配置凭据）`,
            }))}
          />
        </Form.Item>
        <Form.Item
          label="模型 ID"
          name="modelKey"
          required
          extra={model ? '连接和模型 ID 已锁定。如需更换，请添加新模型。' : '填写实际请求使用的标识，同一连接下不可重复。'}
        >
          <Input disabled={!!model || pending} placeholder="填写服务商提供的模型 ID" spellCheck={false} />
        </Form.Item>
        <Form.Item label="最大输出 Token" name="maxOutputTokens">
          <Input inputMode="numeric" placeholder="使用服务端默认值" />
        </Form.Item>
        <Form.Item label="可用范围" name="scope" required>
          <Radio.Group>
            <Radio value="all">全部用户</Radio>
            <Radio value="selected">指定用户</Radio>
          </Radio.Group>
        </Form.Item>
        {scope === 'selected' && (
          <Form.Item name="users" label="授权账号" required>
            <UserPicker onSearchUsers={onSearchUsers} disabled={pending} />
          </Form.Item>
        )}
        <Alert
          type="info"
          showIcon
          description={model?.isTranslationDefault ? '这是平台翻译模型。移除授权的用户将无法使用摘要翻译。' : undefined}
          title={model
            ? '移除授权后，已有会话只能查看历史。修改输出上限会清除测试结果，对下一次请求生效。正在生成的回复不受影响。'
            : '新模型默认停用。保存后请先测试连接，通过后才能启用并设为默认。'}
        />
      </Form>
    </Drawer>
  )
}
