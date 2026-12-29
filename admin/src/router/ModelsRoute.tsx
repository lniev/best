import { Button, Spin } from 'antd'
import { lazy, Suspense } from 'react'
import { Link, useOutletContext } from 'react-router'
import type { ModelAccessState } from '@/pages/models/useModelAccess'

const ModelsPage = lazy(() => import('@/pages/models/ModelsPage'))

export default function ModelsRoute() {
  const access = useOutletContext<ModelAccessState>()

  if (access.pending) return <p role="status"><Spin size="small" /> 正在核验管理权限…</p>
  if (!access.allowed) {
    return (
      <section className="not-found">
        <p role="alert">{access.failed ? '暂时无法核验管理权限。' : '当前账号没有模型管理权限。'}</p>
        <Button type="link" onClick={access.retry}>{access.failed ? '重试' : '重新核验'}</Button>
        <Link to="/" replace>返回首页</Link>
      </section>
    )
  }

  return (
    <Suspense fallback={<p role="status">正在加载模型管理…</p>}>
      <ModelsPage key={access.visit} userId={access.userId} visit={access.visit} />
    </Suspense>
  )
}
