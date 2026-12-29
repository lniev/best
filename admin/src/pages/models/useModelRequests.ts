import { ErrorCode } from '@best/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useLayoutEffect, useRef } from 'react'
import { ApiError, authClient } from '@/api/client'
import { modelAccessKey } from './useModelAccess'

export function modelDataKey(userId: number, visit: string) {
  return ['model-management', userId, visit] as const
}

export function useModelRequests(userId: number, visit: string) {
  const client = useQueryClient()
  const scope = useRef<AbortController | null>(null)

  useLayoutEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    return () => controller.abort()
  }, [userId, visit])

  return useCallback(async <T>(
    operation: (signal: AbortSignal) => Promise<T>,
    options: { signal: AbortSignal } | { onSaved: (value: T) => void },
  ): Promise<T> => {
    const page = scope.current
    const accessKey = modelAccessKey(userId, visit)
    const cancelled = new Error('操作已取消，请重新核验权限')
    if (!page) throw cancelled
    const signal = 'signal' in options ? AbortSignal.any([page.signal, options.signal]) : page.signal

    function checkAccess() {
      const access = client.getQueryState(accessKey)
      if (signal.aborted || authClient.getSnapshot().user?.id !== userId ||
        access?.status !== 'success' || access.data !== true) throw cancelled
    }

    checkAccess()
    let result: T
    try {
      result = await operation(signal)
    } catch (error) {
      checkAccess()
      if (error instanceof ApiError) {
        const expired = error.status === 401 || error.code === ErrorCode.TOKEN_EXPIRED ||
          error.code === ErrorCode.TOKEN_INVALID || error.code === ErrorCode.UNAUTHORIZED
        if (expired || error.status === 403 || error.code === ErrorCode.FORBIDDEN) {
          // 拒绝先于正在进行的权限复查生效，禁止迟到的授权和业务结果写回。
          page.abort()
          void client.cancelQueries({ queryKey: accessKey })
          client.setQueryData(accessKey, expired ? null : false)
          client.removeQueries({ queryKey: modelDataKey(userId, visit) })
          throw cancelled
        }
        if ('onSaved' in options && (error.status === 409 || error.status === 404 ||
          error.code === ErrorCode.CONFLICT)) {
          void client.invalidateQueries({ queryKey: modelDataKey(userId, visit) })
          throw new Error('模型状态已变化或模型 ID 重复，请核对最新列表后重试')
        }
        if (error.status === 400) throw new Error('请检查模型参数、服务商和所选账号是否有效')
        if (error.status === 429) throw new Error('操作过于频繁，请稍后再试')
      }
      throw new Error('暂时无法确认操作结果，请刷新列表后核对')
    }
    checkAccess()
    if ('onSaved' in options) options.onSaved(result)
    return result
  }, [client, userId, visit])
}
