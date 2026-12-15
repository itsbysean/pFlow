// Git runs locally. Pass only executable lookup and OS paths, never the agent's tokens.
export function gitEnvironment() {
  const env = {
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
  };
  for (const key of ['PATH', 'HOME', 'SystemRoot', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'XDG_CONFIG_HOME']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}
