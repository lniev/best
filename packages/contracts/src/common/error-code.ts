/**
 * Supported business codes.
 *
 * 3xxxx (admin) is reserved. 4xxxx is for Agent business codes.
 *
 * 业务失败响应的 `code` 取自本枚举（成功响应固定为 `0`），HTTP 状态和中文文案由服务端映射。
 * 当前实际号段：10001-10005 为通用业务错误，20001-20004 为认证与会话错误，
 * 40001 为插件任务占用，90001 为未分类异常的系统兜底错误。
 */
export enum ErrorCode {
  /** 请求参数校验失败：请求参数未通过 Schema 校验（含 HTTP 400 异常映射），HTTP 400 */
  INVALID_PARAMS = 10001,
  /** 无操作权限：权限校验未通过或跨源请求被拒绝，HTTP 403 */
  FORBIDDEN = 10002,
  /** 资源不存在：访问的路由或资源未找到（含 HTTP 404 异常映射），HTTP 404 */
  NOT_FOUND = 10003,
  /** 请求过于频繁：触发限流（登录每个 IP 每 60 秒最多 10 次），HTTP 429 */
  TOO_MANY_REQUESTS = 10004,
  /** 资源冲突：资源状态冲突（含 HTTP 409 异常映射），HTTP 409 */
  CONFLICT = 10005,
  /** 系统内部错误：未捕获异常或未映射的 HttpException 兜底，通常 HTTP 500，可能保留原 HTTP 状态 */
  INTERNAL_ERROR = 90001,
  /** 账号或密码错误：用户名不存在、密码不匹配或账号已停用，HTTP 401 */
  INVALID_CREDENTIALS = 20001,
  /** 无效令牌：Bearer 格式错误、JWT 校验失败，或刷新令牌不存在、已撤销、用户已停用，HTTP 401 */
  TOKEN_INVALID = 20002,
  /** 令牌过期：访问令牌过期或刷新会话超过 7 天有效期，HTTP 401 */
  TOKEN_EXPIRED = 20003,
  /** 未提供登录凭证：缺少 Authorization 请求头或刷新 Cookie（含 HTTP 401 异常映射），HTTP 401 */
  UNAUTHORIZED = 20004,
  /** 插件任务占用：当前安装最近有任务在用，暂不能升级，HTTP 409 */
  PLUGIN_TASK_BUSY = 40001,
}
