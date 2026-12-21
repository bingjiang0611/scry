export const QODER_AUTH_COPY = {
  title: 'Qoder 登录数据被系统拦截',
  detail: (canOpenSystemSettings: boolean, credentialPath: string): string => canOpenSystemSettings
    ? 'macOS 阻止了 Scry 读取 Qoder 的登录数据。请在「系统设置 → 隐私与安全性 → 文件与文件夹」中允许 Scry 访问 Qoder 数据；返回后会自动重新检查。'
    : `Scry 无权读取 Qoder 的登录数据。请检查 ${credentialPath} 的所属用户与读权限后重试。`,
  openSettings: '打开系统设置',
  recheck: '重新检查',
  checking: '正在检查…'
} as const
