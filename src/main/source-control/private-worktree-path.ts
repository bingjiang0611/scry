const PRIVATE_NAMES = new Set([
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.netrc', '.pypirc', '.git', '.gitconfig', '.git-credentials',
  '.gnupg', '.scry', '.ssh', '.aws', '.kube', '.docker', '.azure', '.credentials', '.secrets',
  'auth.json', 'credentials.json', 'secrets.json', 'application_default_credentials.json'
])
const PRIVATE_PATTERN = /^(?:\.env(?:rc)?(?:\.|$)|id_(?:rsa|ed25519|dsa|ecdsa)$)|\.(?:pem|key|p12|pfx|jks|keystore)$/i

export function isPrivateWorktreeName(name: string): boolean {
  return PRIVATE_NAMES.has(name.toLowerCase()) || PRIVATE_PATTERN.test(name)
}
