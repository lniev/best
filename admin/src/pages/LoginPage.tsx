import { EyeInvisibleOutlined, EyeOutlined } from '@ant-design/icons'
import { SessionError } from '@best/auth-client'
import { loginSchema } from '@best/contracts'
import { Button, Input } from 'antd'
import { useRef, useState, type SubmitEvent } from 'react'
import { authClient } from '@/api/client'

export default function LoginPage() {
  const [visible, setVisible] = useState(false)
  const [invalid, setInvalid] = useState<string>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const submitting = useRef(false)

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting.current) return

    const form = event.currentTarget
    const fields = new FormData(form)
    const result = loginSchema.safeParse({
      username: fields.get('username'),
      password: fields.get('password'),
    })
    if (!result.success) {
      const field = result.error.issues[0].path[0] === 'username' ? 'username' : 'password'
      setInvalid(field)
      setError(field === 'username' ? '请输入用户名' : '请输入密码')
      form.querySelector<HTMLInputElement>(`[name="${field}"]`)?.focus()
      return
    }

    submitting.current = true
    setPending(true)
    setInvalid(undefined)
    setError('')
    try {
      await authClient.login(result.data)
    } catch (reason) {
      setError(reason instanceof SessionError ? reason.message : '登录失败，请重试')
    } finally {
      submitting.current = false
      setPending(false)
    }
  }

  return (
    <main className="session-page">
      <section className="login-card" aria-labelledby="login-title">
        <h1 id="login-title">
          <img className="brand-mark" src="/everon-symbol.svg" alt="" width="36" height="36" />
          Everon 平台管理
        </h1>
        <form
          aria-label="登录"
          aria-busy={pending}
          noValidate
          onSubmit={submit}
          onInput={() => {
            setInvalid(undefined)
            setError('')
          }}
        >
          <label htmlFor="username">用户名</label>
          <Input
            id="username"
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            size="large"
            placeholder="请输入用户名"
            required
            readOnly={pending}
            aria-invalid={invalid === 'username'}
            aria-describedby={invalid === 'username' ? 'login-error' : undefined}
            status={invalid === 'username' ? 'error' : undefined}
          />
          <label htmlFor="password">密码</label>
          <Input
            id="password"
            name="password"
            type={visible ? 'text' : 'password'}
            autoComplete="current-password"
            size="large"
            placeholder="请输入密码"
            required
            readOnly={pending}
            aria-invalid={invalid === 'password'}
            aria-describedby={invalid === 'password' ? 'login-error' : undefined}
            status={invalid === 'password' ? 'error' : undefined}
            suffix={
              <button
                type="button"
                aria-label={visible ? '隐藏密码' : '显示密码'}
                onClick={() => setVisible(!visible)}
              >
                {visible ? <EyeOutlined /> : <EyeInvisibleOutlined />}
              </button>
            }
          />
          <p id="login-error" role="alert">{error}</p>
          <Button type="primary" htmlType="submit" size="large" block loading={pending}>
            {pending ? '正在登录…' : '登录'}
          </Button>
        </form>
      </section>
    </main>
  )
}
