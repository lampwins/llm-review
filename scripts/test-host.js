'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const project = path.resolve(__dirname, '..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-review-host-'));
const workspace = path.join(temporary, 'worktree');

try {
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'sample.js'), 'const mode = "default";\n');
  fs.writeFileSync(path.join(temporary, 'node-path'), process.execPath);
  const args = [
    '--wait', '--verbose', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
    '--user-data-dir', path.join(temporary, 'profile'),
    '--extensions-dir', path.join(temporary, 'extensions'),
    '--extensionDevelopmentPath=' + project,
    '--extensionTestsPath=' + path.join(project, 'test', 'host', 'index.js'),
    workspace,
  ];
  // Use the executable directly on Windows so paths with spaces stay intact.
  const executable = process.env.VSCODE_CLI || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe')
    : 'code');
  const result = spawnSync(executable, args, {
    stdio: 'inherit', timeout: 90_000,
    env: { ...process.env, LLM_REVIEW_HOME: path.join(temporary, 'review home') },
  });
  if (result.error) throw result.error;
  const report = path.join(temporary, 'result.json');
  if (!fs.existsSync(report)) throw new Error('VS Code exited before its extension host completed the smoke test.');
  const { passed, error } = JSON.parse(fs.readFileSync(report, 'utf8'));
  if (!passed || result.status !== 0) throw new Error(error || `VS Code exited with status ${result.status}.`);
  console.log('VS Code extension-host smoke test passed.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
