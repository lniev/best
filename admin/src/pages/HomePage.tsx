import { CalendarOutlined } from '@ant-design/icons'
import { useEffect, useState } from 'react'

export default function HomePage() {
  const [today, setToday] = useState(() => new Date())

  useEffect(() => {
    const midnight = new Date(today)
    midnight.setHours(24, 0, 0, 0)
    const timer = window.setTimeout(
      () => setToday(new Date()),
      midnight.getTime() - Date.now(),
    )
    return () => window.clearTimeout(timer)
  }, [today])

  return (
    <section className="welcome">
      <h2>欢迎使用 Everon 平台管理</h2>
      <p>
        <CalendarOutlined aria-hidden="true" />
        {today.toLocaleDateString('zh-CN', { dateStyle: 'full' })}
      </p>
    </section>
  )
}
