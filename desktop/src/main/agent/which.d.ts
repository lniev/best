declare module 'which' {
  const which: { sync(name: string, options: { nothrow: true; path?: string }): string | null }
  export default which
}
