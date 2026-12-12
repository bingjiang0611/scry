export interface QuotaContext {
  home: string
  env: NodeJS.ProcessEnv
  executable?: string
  signal: AbortSignal
}
