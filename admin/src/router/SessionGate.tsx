import { Button, Spin } from 'antd'
import { useSyncExternalStore } from 'react'
import { Navigate } from 'react-router'
import { authClient } from '@/api/client'
import AdminLayout from '@/layouts/AdminLayout'
import LoginPage from '@/pages/LoginPage'

export default function SessionGate({ login = false }: { login?: boolean }) {
  const { status, user } = useSyncExternalStore(authClient.subscribe, authClient.getSnapshot)

  if (status === 'loading') {
    return <main className="session-page" role="status"><Spin />正在恢复登录状态…</main>
  }

  if (status === 'error') {
    return (
      <main className="session-page">
        <p role="alert">暂时无法恢复登录状态，请稍后重试。</p>
        <Button type="primary" onClick={() => authClient.restore()}>重试</Button>
      </main>
    )
  }

  if (login) return user ? <Navigate to="/" replace /> : <LoginPage />
  if (!user) return <Navigate to="/login" replace />
  return <AdminLayout key={user.id} userId={user.id} username={user.username} />
}
