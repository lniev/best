import { ErrorCode, modelAccessSchema } from '@best/contracts'
import { useQuery } from '@tanstack/react-query'
import { useLocation } from 'react-router'
import { ApiError } from '@/api/client'
import { getModelAccess } from '@/api/generated'

export function modelAccessKey(userId: number, visit: string) {
  return ['model-access', userId, visit] as const
}

export type ModelAccessState = ReturnType<typeof useModelAccess>

export function useModelAccess(userId: number) {
  // 每次进入管理页重新核验，不能沿用首页导航的授权结果。
  const { key: visit } = useLocation()
  // 写请求收到 401 时标记为未核验，不能将会话过期误报为账号无权限。
  const access = useQuery<boolean | null>({
    queryKey: modelAccessKey(userId, visit),
    gcTime: 0,
    networkMode: 'always',
    refetchOnReconnect: true,
    async queryFn({ signal }) {
      try {
        return modelAccessSchema.parse(await getModelAccess({ signal })).canManageModels
      } catch (error) {
        if (error instanceof ApiError &&
          (error.status === 403 || error.code === ErrorCode.FORBIDDEN)) return false
        throw new Error('暂时无法核验管理权限')
      }
    },
  })

  const allowed = access.isSuccess && access.data === true
  return {
    userId,
    visit,
    allowed,
    pending: access.isPending || (!allowed && access.isFetching),
    failed: (access.isError || access.data === null) && !access.isFetching,
    retry: () => { void access.refetch() },
  }
}
