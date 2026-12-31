// Reserved for desktop snapshots and local preferences only. Real Best
// account IDs fit in a signed PostgreSQL Int. This is never a cloud identity.
export const LOCAL_PROFILE_ID = 2_147_483_648

// Only this fixed signal may trigger another attempt to open local history.
export const HISTORY_BUSY = 'EVERON_HISTORY_BUSY'
export const HISTORY_BUSY_MESSAGE = '另一个 Everon 实例正在使用本机历史，请先退出另一个实例。'
