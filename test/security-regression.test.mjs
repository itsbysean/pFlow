import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {generateHTML} from '../builder/html.mjs';
import {prepareBuild} from '../builder/pipeline.mjs';
import {createSourceProcessor} from '../builder/sources.mjs';
import {checkPublication, containsCredential, privatePath} from '../validation/evidence-policy.mjs';
import {gitEnvironment} from '../src/skills/pflow-impact/scripts/git-environment.mjs';

const runtime = fileURLToPath(new URL('../skills/pflow/scripts/pflow.mjs', import.meta.url));
const marker = 'PFLOW_FAKE_ONLY_0821';
function fixture(t) {
  const repositoryRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'pflow-security-')));
  t.after(() => rmSync(repositoryRoot, {recursive: true, force: true}));
  const input = path.join(repositoryRoot, 'examples/a-sync');
  cpSync(new URL('../examples/a-sync', import.meta.url), input, {recursive: true});
  const output = path.join(repositoryRoot, 'architecture.html');
  const run = () => spawnSync(process.execPath, [runtime, 'build', '--input', input,
    '--repository-root', repositoryRoot, '--output', output], {cwd: repositoryRoot, env: {PATH: ''}, encoding: 'utf8'});
  return {input, repositoryRoot, output, run};
}

test('private evidence is excluded by name and after symlink resolution', t => {
  for (const name of ['.env', 'ops/.env.local', '.ssh/config', 'config/credentials.json',
    'client.p12', 'service.key', '.aws/config', 'dir/SECRETS.YAML']) assert.ok(privatePath(name), name);
  const {repositoryRoot} = fixture(t);
  const file = path.join(repositoryRoot, '.pypirc');
  writeFileSync(file, marker);
  symlinkSync(file, path.join(repositoryRoot, 'public.txt'));
  const processor = createSourceProcessor({repositoryRoot});
  for (const name of ['.pypirc', 'public.txt']) {
    assert.throws(() => processor.readText(path.join(repositoryRoot, name)), /Private evidence/);
    const result = processor.extract([{id: 'src_test', path: name, startLine: 1, endLine: 1}]);
    assert.deepEqual(result.snippets, []);
    assert.equal(result.diagnostics[0].severity, 'error');
  }
});

test('common literal credentials are rejected without echoing their contents', () => {
  for (const value of ['password='+marker, 'DB_PASSWORD: "'+marker+'"', 'apiKey = '+marker,
    'postgres://user:'+marker+'@example.invalid', 'Authorization: Bearer '+marker,
    '-----BEGIN PRIVATE KEY-----\n'+marker, 'client_secret='+marker, '<password>'+marker+'</password>']) {
    assert.ok(containsCredential(value));
    assert.throws(() => checkPublication({summary: value}), error =>
      /Possible credential/.test(error.message) && !error.message.includes(marker));
  }
  assert.throws(() => checkPublication({attributes: {'database.password': marker}}), /credential/);
  for (const value of ['passwordEnv: DB_PASSWORD', 'password=process.env.DB_PASSWORD',
    'password=${DB_PASSWORD}', 'Check the password reset flow.', 'token == expected']) {
    assert.equal(containsCredential(value), false, value);
  }
});

test('packaged CLI omits all excerpts of a suspect source and retains unrelated excerpts', t => {
  const {input, run, output} = fixture(t);
  const file = path.join(input, 'sources/state.py.txt');
  const lines = readFileSync(file, 'utf8').split('\n');
  lines[2] += '  # password='+marker;
  writeFileSync(file, lines.join('\n'));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Possible credential/);
  const html = readFileSync(output, 'utf8');
  assert.ok(!(result.stdout + result.stderr + html).includes(marker));
  const [artifact] = JSON.parse(html.match(/id="pflow-data">(.+?)<\/script>/)[1]);
  const ids = artifact.architecture.sources.filter(s => s.path.endsWith('/state.py.txt')).map(s => s.id);
  assert.ok(ids.length && artifact.snippets.length);
  assert.ok(artifact.snippets.every(s => s.sourceIds.every(id => !ids.includes(id))));
});

for (const target of ['Markdown', 'graph']) test(target+' credentials cannot replace prior HTML', t => {
  const {input, output, run} = fixture(t);
  writeFileSync(output, 'previous');
  if (target === 'Markdown') writeFileSync(path.join(input, 'docs/index.md'), '# Guide\n\npassword='+marker);
  else {
    const file = path.join(input, 'architecture.json');
    const data = JSON.parse(readFileSync(file));
    data.flows[0].label = 'password='+marker;
    writeFileSync(file, JSON.stringify(data));
  }
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /credential/);
  assert.ok(!(result.stderr + result.stdout).includes(marker));
  assert.equal(readFileSync(output, 'utf8'), 'previous');
});

test('runtime preserves multilingual HTML without hidden control or formatting characters', t => {
  assert.doesNotMatch(readFileSync(runtime,'utf8'), /[\p{Cf}\p{Variation_Selector}\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/u);
  const f = fixture(t);
  writeFileSync(path.join(f.input,'docs/index.md'), '\n\n한글 · 日本語 · &amp; < >\n', {flag:'a'});
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(f.output,'utf8'), generateHTML(prepareBuild(f)));
});

test('Git subprocesses do not inherit arbitrary agent environment variables', t => {
  process.env.PFLOW_TEST_SENTINEL = marker;
  t.after(() => { delete process.env.PFLOW_TEST_SENTINEL; });
  const env = gitEnvironment();
  assert.equal(env.PFLOW_TEST_SENTINEL, undefined);
  assert.equal(env.GIT_ALLOW_PROTOCOL, '');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
});

test('invalid JSON does not echo input text in CLI diagnostics', t => {
  const {input, run} = fixture(t);
  writeFileSync(path.join(input, 'architecture.json'), marker);
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid JSON/);
  assert.ok(!result.stderr.includes(marker));
});
