import {
  ApiOutlined,
  AppstoreOutlined,
  InfoCircleOutlined,
  LockOutlined,
  PlusOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import type {
  AiModel,
  CreateAiModelDto,
  ModelProvider,
  ModelUserPage,
  ModelUserQueryDto,
  UpdateAiModelDto,
} from '@best/contracts'
import { Alert, Button, Empty, Input, Select, Spin, Tabs, Tag, message } from 'antd'
import { useRef, useState } from 'react'
import ModelEditor from './ModelEditor'
import ModelTable from './ModelTable'
import TranslationModel from './TranslationModel'
import ModelConfirmation, { type Confirmation } from './ModelConfirmation'
import './models.css'

export interface ModelsViewProps {
  models: AiModel[]
  providers: ModelProvider[]
  loading: boolean
  error?: string | null
  onRefresh: () => void
  onSearchUsers: (query: ModelUserQueryDto, signal: AbortSignal) => Promise<ModelUserPage>
  onCreate: (data: CreateAiModelDto) => Promise<AiModel>
  onUpdate: (id: string, data: UpdateAiModelDto) => Promise<AiModel>
  onTest: (id: string) => Promise<AiModel>
  onSetEnabled: (id: string, enabled: boolean) => Promise<AiModel>
  onSetDefault: (id: string) => Promise<AiModel>
  onSetTranslation: (id: string) => Promise<AiModel>
}

export default function ModelsView(props: ModelsViewProps) {
  const { models, providers, loading, error, onRefresh } = props
  const [notice, contextHolder] = message.useMessage()
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [editor, setEditor] = useState<{ model?: AiModel }>()
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const [enabling, setEnabling] = useState<string>()
  const enablingRef = useRef(false)

  const keyword = search.trim().toLowerCase()
  const filtered = models.filter(model =>
    (status === 'all' || model.enabled === (status === 'enabled')) &&
    (model.name.toLowerCase().includes(keyword) || model.modelKey.toLowerCase().includes(keyword)),
  )
  const current = models.find(model => model.isDefault)
  const translation = models.find(model => model.isTranslationDefault)
  const busy = loading || !!enabling || !!error

  async function enable(model: AiModel) {
    if (enablingRef.current || busy || model.enabled || model.lastTestStatus !== 'passed') return
    enablingRef.current = true
    setEnabling(model.id)
    try {
      await props.onSetEnabled(model.id, true)
      void notice.success('模型已启用')
    } catch (reason) {
      void notice.error(reason instanceof Error ? reason.message : '启用失败，请重试')
    } finally {
      enablingRef.current = false
      setEnabling(undefined)
    }
  }

  const list = (
    <>
      <TranslationModel
        current={translation}
        models={models}
        providers={providers}
        busy={busy}
        onChoose={model => setConfirmation({ action: 'translation', model })}
      />
      <div className="models-toolbar">
        <Input
          allowClear
          aria-label="搜索名称或模型 ID"
          placeholder="搜索名称或模型 ID"
          prefix={<SearchOutlined aria-hidden="true" />}
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
        <Select
          aria-label="筛选启用状态"
          value={status}
          onChange={setStatus}
          options={[
            { value: 'all', label: '全部状态' },
            { value: 'enabled', label: '已启用' },
            { value: 'disabled', label: '已停用' },
          ]}
        />
        <Button
          type="primary"
          icon={<PlusOutlined />}
          disabled={busy || !providers.length}
          onClick={() => setEditor({})}
        >
          添加模型
        </Button>
      </div>
      {!providers.length && !loading && !error && (
        <Alert type="warning" title="暂无服务商连接，请先在服务端配置。" showIcon />
      )}
      {filtered.length ? (
        <ModelTable
          models={filtered}
          providers={providers}
          busy={busy}
          enabling={enabling}
          onEnable={enable}
          onConfirm={setConfirmation}
          onEdit={model => setEditor({ model })}
        />
      ) : !loading && !error && (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={models.length ? '未找到匹配的模型' : '暂无模型'}>
          {!!models.length && (
            <Button onClick={() => { setSearch(''); setStatus('all') }}>清空筛选</Button>
          )}
        </Empty>
      )}
      <div className="models-count" aria-live="polite">
        共 {filtered.length} 个模型 · 已启用 {filtered.filter(model => model.enabled).length} 个
      </div>
      <p className="models-note">
        <InfoCircleOutlined aria-hidden="true" /> {current
          ? <>有权限的用户新建会话时默认使用 <strong>{current.name}</strong>，其他用户需手动选择。</>
          : '尚未设置默认模型，新建会话需手动选择。'}
        已有会话继续使用原模型。
      </p>
    </>
  )

  return (
    <section className="models-view" aria-label="模型管理">
      {contextHolder}
      {error && (
        <Alert
          type="error"
          title={error}
          showIcon
          action={<Button size="small" loading={loading} onClick={onRefresh}>重新加载</Button>}
        />
      )}
      <Spin spinning={loading}>
        {!models.length && (loading || error) ? (
          loading && <div className="models-note">正在加载模型…</div>
        ) : (
          <Tabs
            items={[
              { key: 'models', label: '模型列表', icon: <AppstoreOutlined />, children: list },
              {
                key: 'providers',
                label: '服务商连接',
                icon: <ApiOutlined />,
                children: <Providers providers={providers} models={models} />,
              },
            ]}
          />
        )}
      </Spin>
      {editor && (
        <ModelEditor
          {...editor}
          models={models}
          providers={providers}
          onSearchUsers={props.onSearchUsers}
          onCreate={props.onCreate}
          onUpdate={props.onUpdate}
          onClose={() => setEditor(undefined)}
          onSaved={() => void notice.success(editor.model ? '已保存修改' : '已添加模型，请先测试连接')}
        />
      )}
      {confirmation && (
        <ModelConfirmation
          confirmation={confirmation}
          current={confirmation.action === 'translation' ? translation : current}
          provider={providers.find(provider => provider.id === confirmation.model.providerId)}
          onTest={props.onTest}
          onSetEnabled={props.onSetEnabled}
          onSetDefault={props.onSetDefault}
          onSetTranslation={props.onSetTranslation}
          onClose={() => setConfirmation(undefined)}
          onSuccess={text => void notice.success(text)}
        />
      )}
    </section>
  )
}

function Providers({ models, providers }: Pick<ModelsViewProps, 'models' | 'providers'>) {
  return (
    <>
      <p className="models-note">连接由服务端配置，多个模型可共用同一连接。密钥仅由服务端保管。</p>
      {!providers.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无服务商连接" />}
      {providers.map(provider => {
        const linked = models.filter(model => model.providerId === provider.id)
        return (
          <article className="models-provider" key={provider.id}>
            <h3><ApiOutlined aria-hidden="true" /> {provider.name}</h3>
            <dl>
              <dt>协议</dt><dd>OpenAI 兼容 · Chat Completions</dd>
              <dt>接口根地址</dt><dd><code>{provider.baseUrl}</code></dd>
              <dt>服务端凭据</dt>
              <dd>
                <Tag icon={<LockOutlined />} color={provider.configured ? 'success' : 'warning'}>
                  {provider.configured ? '已配置' : '未配置'}
                </Tag>
              </dd>
              <dt>关联模型 ({linked.length})</dt>
              <dd>
                {linked.length ? linked.map(model => (
                  <div key={model.id}>{model.name} · <code>{model.modelKey}</code></div>
                )) : '暂无关联模型'}
              </dd>
            </dl>
          </article>
        )
      })}
    </>
  )
}
