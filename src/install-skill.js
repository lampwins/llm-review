'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { installCli, writeGenerated } = require('./review-file');
const { reviewHome } = require('./storage-paths');

const skillName = 'review-followup';
const bundled = path.join(__dirname, '..', 'skills', skillName, 'SKILL.md');
const usage = 'Usage: node src/install-skill.js [codex|claude]';
// SHA-256 of unmodified skills shipped in 0.3, 0.4–0.5, 0.6, and 0.7.
const priorReleases = new Set([
  'b8b8c91786482fb6541c2125155eaddc63c184bbb08b2002a5631b203461a5fb',
  '53f4c731f6548c706b99d55dace2f343db157d1d9c1a3d0b747c7f23bfb79a12',
  'c7c84123eb15ffba77998a2968077a1610f4eb2d07e9e0be34261e1a8f7109e1',
  '6ff6bd9545a0b77a53b586719ff37f37544fc089545626c8db9f41c7d9ec0da6',
]);

async function installSkill(target = 'codex', { homeDir = os.homedir(), claudeConfigDir = process.env.CLAUDE_CONFIG_DIR } = {}) {
  if (target !== 'codex' && target !== 'claude') throw new Error(usage);
  const profile = target === 'codex' ? path.join(homeDir, '.agents') : claudeConfigDir || path.join(homeDir, '.claude');

  const contents = await fs.readFile(bundled, 'utf8');
  const folder = path.resolve(profile, 'skills', skillName);
  await fs.mkdir(folder, { recursive: true });
  if (!(await fs.lstat(folder)).isDirectory()) throw new Error('Expected a skill directory at ' + folder);
  const file = path.join(folder, 'SKILL.md');
  await installCli(reviewHome(homeDir));
  await writeGenerated(file, contents, installed =>
    priorReleases.has(createHash('sha256').update(installed, 'utf8').digest('hex')));
  return file;
}

if (require.main === module) {
  if (process.argv.length > 3) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    installSkill(process.argv[2]).then(file => console.log('Skill installed at ' + file)).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}

module.exports = { installSkill };
