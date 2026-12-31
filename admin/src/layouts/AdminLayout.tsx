import {
  AppstoreOutlined,
  HomeOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
} from '@ant-design/icons'
import { SessionError } from '@best/auth-client'
import { Alert, Button } from 'antd'
import { useState } from 'react'
import { NavLink, Outlet, useMatch } from 'react-router'
import { authClient } from '@/api/client'
import { useModelAccess } from '@/pages/models/useModelAccess'
import { useLayoutStore } from '@/stores/useLayoutStore'

export default function AdminLayout({ userId, username }: { userId: number; username: string }) {
  const { collapsed, toggleSidebar } = useLayoutStore()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const isHome = useMatch('/')
  const isModels = useMatch('/models')
  const access = useModelAccess(userId)
  const toggleLabel = collapsed ? '展开导航' : '收起导航'

  async function logout() {
    if (pending) return
    setPending(true)
    setError('')
    try {
      await authClient.logout()
    } catch (reason) {
      setError(reason instanceof SessionError ? reason.message : '退出失败，请重试')
    } finally {
      setPending(false)
    }
  }

  return (
    <div className={collapsed ? 'admin collapsed' : 'admin'}>
      <div className="brand">
        <img className="brand-mark" src="/everon-symbol.svg" alt="" width="36" height="36" />
        <span className="brand-name">Everon</span>
      </div>
      <header className="topbar">
        <Button
          type="text"
          size="large"
          aria-label={toggleLabel}
          title={toggleLabel}
          aria-controls="navigation"
          aria-expanded={!collapsed}
          icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
          onClick={toggleSidebar}
        />
        <h1>{isHome ? '首页' : isModels ? '模型管理' : '页面未找到'}</h1>
        <span className="account" title={username}>{username}</span>
        <Button
          type="text"
          icon={<LogoutOutlined aria-hidden="true" />}
          loading={pending}
          onClick={logout}
        >
          退出
        </Button>
      </header>
      <nav id="navigation" aria-label="主导航">
        <NavLink to="/" end aria-label="首页" title="首页">
          <HomeOutlined aria-hidden="true" />
          <span>首页</span>
        </NavLink>
        {access.allowed && (
          <NavLink to="/models" end aria-label="模型管理" title="模型管理">
            <AppstoreOutlined aria-hidden="true" />
            <span>模型管理</span>
          </NavLink>
        )}
      </nav>
      <main>
        {error && <Alert type="error" title={error} showIcon />}
        {isHome && access.failed && (
          <Alert
            type="warning"
            showIcon
            title="暂时无法加载管理权限"
            action={<Button size="small" onClick={access.retry}>重试</Button>}
          />
        )}
        <Outlet context={access} />
      </main>
    </div>
  )
}
