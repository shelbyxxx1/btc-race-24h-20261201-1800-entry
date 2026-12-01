import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { replay, setup, ROOT, DAY_SHIFT } from './replay.mjs';

const kitDirectory = process.argv[2];
assert(kitDirectory, 'Usage: node tests/check-determinism.mjs <kit>');

function saveText(relativePath, source) {
  const target = resolve(ROOT, relativePath);
  if (existsSync(target)) {
    assert.equal(readFileSync(target, 'utf8'), source, `Existing fixture changed: ${relativePath}`);
    return;
  }
  const lines = source.trimEnd().split('\n');
  for (let offset = 0; offset < lines.length; offset += 50) {
    const added = lines.slice(offset, offset + 50).map((line) => `+${line}`).join('\n');
    const operation = offset === 0
      ? `*** Add File: ${relativePath}\n${added}`
      : `*** Update File: ${relativePath}\n@@\n ${lines[offset - 1]}\n${added}`;
    const patch = spawnSync('apply_patch', [`*** Begin Patch\n${operation}\n*** End Patch`], {
      cwd: ROOT, encoding: 'utf8',
    });
    assert.equal(patch.status, 0, patch.stderr || patch.stdout);
  }
}

for (const [name, shift] of [['dev', 0], ['race', DAY_SHIFT]]) {
  const { hello, bars, schema } = setup(kitDirectory, shift);
  const recorded = await replay(hello, bars, schema);
  const fixturePath = `.local/${name}-fixture.ndjson`;
  saveText(fixturePath, recorded.fixture);
  const input = readFileSync(resolve(ROOT, fixturePath));
  const outputs = [];
  for (let repetition = 1; repetition <= 2; repetition++) {
    const result = spawnSync(process.execPath, ['main.ts'], {
      cwd: ROOT, input, encoding: 'utf8', env: {}, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, recorded.stdout);
    const outputPath = `.local/${name}-run-${repetition}.ndjson`;
    saveText(outputPath, result.stdout);
    outputs.push(outputPath);
  }
  const diff = spawnSync('diff', ['--', ...outputs], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(diff.status, 0, diff.stdout || diff.stderr);
  console.log(JSON.stringify({
    mode: name, identical: true, diffExit: diff.status, replies: recorded.replies.length,
    trades: recorded.trades, pnlQuoteUnits: recorded.pnl.toString(),
    stdoutSha256: createHash('sha256').update(recorded.stdout).digest('hex'), fixture: fixturePath,
  }));
}
