import { CloseOutlined, SearchOutlined } from '@ant-design/icons'
import type { ModelUser, ModelUserPage } from '@best/contracts'
import { Button, Checkbox, Input, Pagination, Spin, type InputRef } from 'antd'
import { useEffect, useRef, useState } from 'react'
import type { ModelsViewProps } from './ModelsView'

interface UserPickerProps extends Pick<ModelsViewProps, 'onSearchUsers'> {
  id?: string
  value?: ModelUser[]
  onChange?: (users: ModelUser[]) => void
  disabled: boolean
}

export default function UserPicker({ id, value = [], onChange, onSearchUsers, disabled }: UserPickerProps) {
  const input = useRef<InputRef>(null)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<ModelUserPage | 'error'>()
  const selected = new Set(value.map(user => user.id))

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const timer = window.setTimeout(async () => {
      try {
        const users = await onSearchUsers({ search: search.trim(), page, pageSize: 10 }, signal)
        if (!signal.aborted) setResult(users)
      } catch {
        if (!signal.aborted) setResult('error')
      }
    }, 250)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [search, page, attempt, onSearchUsers])

  function remove(user: ModelUser) {
    onChange?.(value.filter(item => item.id !== user.id))
  }

  return (
    <div className="models-users">
      <div aria-live="polite">已选 {value.length} 人</div>
      {!!value.length && (
        <div className="models-picked">
          {value.map(user => (
            <button
              key={user.id}
              type="button"
              aria-label={`移除 ${user.username}`}
              disabled={disabled}
              onClick={() => { remove(user); input.current?.focus() }}
            >
              {user.username}<CloseOutlined aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
      <Input
        id={id}
        ref={input}
        prefix={<SearchOutlined aria-hidden="true" />}
        placeholder="按账号搜索"
        maxLength={200}
        aria-label="按账号搜索"
        allowClear
        value={search}
        onPressEnter={event => event.preventDefault()}
        onChange={event => {
          setResult(undefined)
          setSearch(event.target.value)
          setPage(1)
        }}
      />
      <div className="models-options" role="group" aria-label="账号搜索结果">
        {!result ? (
          <span role="status"><Spin size="small" /> 正在加载账号…</span>
        ) : result === 'error' ? (
          <div role="alert">
            账号加载失败
            <Button type="link" onClick={() => { setResult(undefined); setAttempt(attempt + 1) }}>重试</Button>
          </div>
        ) : (
          <>
            {!result.list.length && <span role="status">没有匹配的账号</span>}
            {result.list.map(user => (
              <Checkbox
                key={user.id}
                checked={selected.has(user.id)}
                onChange={event => event.target.checked ? onChange?.([...value, user]) : remove(user)}
              >
                {user.username}
              </Checkbox>
            ))}
            <Pagination
              size="small"
              simple={{ readOnly: true }}
              hideOnSinglePage
              current={page}
              pageSize={result.pageSize}
              total={result.total}
              disabled={disabled}
              onChange={next => { setResult(undefined); setPage(next) }}
            />
          </>
        )}
      </div>
    </div>
  )
}
