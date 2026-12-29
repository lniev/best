import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from '@/App'
import { authClient } from '@/api/client'
import '@/styles/global.css'

// SPA 每次加载只恢复一次，不随 StrictMode 的组件重挂载重复轮换。
void authClient.restore()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
