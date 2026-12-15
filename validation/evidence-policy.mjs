// Check both the requested name and its canonical target before opening evidence.
const privateName = /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.ssh|\.aws|\.kube|\.docker|\.gnupg|\.secrets?|credentials?(?:\..*)?|secrets?(?:\.(?:json|ya?ml|xml|toml|ini|properties|env))?|application_default_credentials\.json|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i;

export function privatePath(name) {
  return name.split(/[\\/]/).some(part => privateName.test(part));
}

export function checkEvidencePath(name) {
  if (privatePath(name)) throw new Error('Private evidence path excluded. Cite a safe caller instead.');
}

// These checks catch common accidental disclosures. They cannot certify arbitrary text.
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/i;
const userInfo = /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/@:]+:[^\s/@]+@/i;
const authHeader = /\b(?:Bearer|Authorization:[ \t]*Basic)[ \t]+[A-Za-z0-9._~+/-]{8,}={0,2}/i;
const knownToken = /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16}|sk-(?:proj-)?[A-Za-z0-9_-]{24,})\b/;
const fieldName = '(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|client[_-]?secret|private[_-]?key|secret[_-]?access[_-]?key)';
const field = '(?:^|[^a-z0-9])' + fieldName;
const xmlValue = new RegExp('<' + fieldName + String.raw`\s*>\s*([^<]+)`, 'gi');
const secretField = new RegExp(field + '$', 'i');
const assignment = new RegExp(field + String.raw`["']?\s*(?::|=(?!=))\s*(?:"([^"]+)"|'([^']+)'|([^\s,;"'<>]+))`, 'gi');
const reference = /^(?:\$\{[\w.]+\}|\$[\w]+|process\.env\.[\w]+|null|undefined|\*+|\[redacted\])$/i;

export function containsCredential(text) {
  if (privateKey.test(text) || userInfo.test(text) || authHeader.test(text) || knownToken.test(text)) return true;
  for (const [, value] of text.matchAll(xmlValue)) {
    if (value.trim() && !reference.test(value.trim())) return true;
  }
  for (const [, double, single, bare] of text.matchAll(assignment)) {
    if (!reference.test(double ?? single ?? bare)) return true;
  }
  return false;
}

const refuse = () => { throw new Error('Possible credential in documentation. Remove it before publication.'); };

export function checkPublication(value) {
  if (typeof value === 'string') {
    if (containsCredential(value)) refuse();
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (containsCredential(key)) refuse();
      if (secretField.test(key) && child != null && child !== '' && !reference.test(String(child))) refuse();
      checkPublication(child);
    }
  }
}
