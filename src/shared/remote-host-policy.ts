export function remoteHostEnabled(value: string | undefined, isPackaged: boolean): boolean {
  if (value === '1') return true
  if (value === '0') return false
  return value === undefined && isPackaged
}

export function remoteNetworkEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.SCRY_TEST_APP !== '1') return env
  return {
    ...env,
    SCRY_REMOTE_HOST: env.SCRY_REMOTE_HOST ?? '0',
    SCRY_REMOTE_RELAY_ENABLED: env.SCRY_REMOTE_RELAY_WS ? env.SCRY_REMOTE_RELAY_ENABLED : '0',
    SCRY_REMOTE_LAN: env.SCRY_REMOTE_LAN ?? '0'
  }
}
