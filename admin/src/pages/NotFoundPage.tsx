import { ArrowLeftOutlined } from '@ant-design/icons'
import { Link } from 'react-router'

export default function NotFoundPage() {
  return (
    <section className="not-found">
      <h2>404</h2>
      <p>找不到这个页面，请检查网址或返回首页。</p>
      <Link to="/" replace>
        <ArrowLeftOutlined aria-hidden="true" />
        返回首页
      </Link>
    </section>
  )
}
