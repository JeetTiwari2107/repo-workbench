const privateDirectories = new Set(['.git', '.aws', '.ssh', '.local', '.docker', '.kube', '.gnupg', '.config', 'credentials', 'node_modules']);
const knownCredential = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36,}\b/;
const privateNames = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'id_ecdsa_sk', 'id_ed25519_sk', '.npmrc', '.pypirc', '.netrc', '.git-credentials', 'credentials.json', 'service-account.json', 'kubeconfig']);

export function containsKnownCredential(text) {
  return knownCredential.test(text);
}

export function isPrivatePath(filePath) {
  const parts = filePath.replaceAll('\\', '/').toLowerCase().split('/');
  const name = parts.at(-1);
  return parts.some((part) => privateDirectories.has(part) || part.includes('.localgit-restore-'))
    || /^\.env(?:\.|$)/.test(name) || /^\.localgit-studio\.env(?:\.|$)/.test(name)
    || privateNames.has(name) || /\.(?:pem|key|p12|pfx)$/.test(name);
}
