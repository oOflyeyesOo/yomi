const assert = require('node:assert');
const { after, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadLocalMappings, LOCAL_MAPPINGS_FILE } = require('../src/addon/localMappings');
// Scratch dirs are owned by this file: track every mkdtemp so both a passing
// run (after hook) and a failed or aborted run (exit hook) remove exactly what
// this file created and never an unrelated leftover with a similar name.
const ownedTempDirs = [];
function makeOwnedTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ownedTempDirs.push({ dir, prefix });
  return dir;
}
function removeOwnedTempDirs() {
  for (const { dir, prefix } of ownedTempDirs.splice(0)) {
    // Ownership check: the mkdtemp basename must still carry our prefix.
    if (!path.basename(dir).startsWith(prefix)) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // A locked leftover must never mask the test or exit result.
    }
  }
}
after(removeOwnedTempDirs);
process.on('exit', removeOwnedTempDirs);

function dataDirWith(content) {
  const dir = makeOwnedTempDir('yomi-local-mappings-');
  if (content !== undefined) {
    fs.writeFileSync(
      path.join(dir, LOCAL_MAPPINGS_FILE),
      typeof content === 'string' ? content : JSON.stringify(content)
    );
  }
  return dir;
}

test('a missing or malformed file yields empty maps', () => {
  for (const dir of [dataDirWith(), dataDirWith('{not json'), dataDirWith({ not: 'an array' })]) {
    const mappings = loadLocalMappings(dir);
    assert.ok(mappings.bySimklId instanceof Map);
    assert.ok(mappings.byAnimePlanetSlug instanceof Map);
    assert.strictEqual(mappings.bySimklId.size, 0);
    assert.strictEqual(mappings.byAnimePlanetSlug.size, 0);
  }
  assert.strictEqual(loadLocalMappings(undefined).bySimklId.size, 0);
  assert.strictEqual(loadLocalMappings('').byAnimePlanetSlug.size, 0);
});

test('valid rows index simkl ids and Anime-Planet slugs, preserving hyphens', () => {
  const mappings = loadLocalMappings(
    dataDirWith([
      { malId: 1, simklId: 12, animePlanetSlug: 'cowboy-bebop' },
      { malId: '2', simklId: '13' },
      { malId: 3, animePlanetSlug: 'a-b-c' },
    ])
  );
  assert.deepStrictEqual([...mappings.bySimklId], [['12', [1]], ['13', [2]]]);
  assert.deepStrictEqual([...mappings.byAnimePlanetSlug], [['cowboy-bebop', [1]], ['a-b-c', [3]]]);
});

test('conflicting rows keep every MAL owner so resolution can stay ambiguous', () => {
  const mappings = loadLocalMappings(
    dataDirWith([
      { malId: 1, simklId: 12, animePlanetSlug: 'shared' },
      { malId: 2, simklId: 12, animePlanetSlug: 'shared' },
      { malId: 2, simklId: 12 },
    ])
  );
  assert.deepStrictEqual(mappings.bySimklId.get('12'), [1, 2]);
  assert.deepStrictEqual(mappings.byAnimePlanetSlug.get('shared'), [1, 2]);
});

test('invalid ids and slugs are ignored, valid fields of the same row kept', () => {
  const longSlug = 'a'.repeat(128);
  const mappings = loadLocalMappings(
    dataDirWith([
      null,
      'row',
      [],
      { malId: 0, simklId: 1 },
      { malId: -1, simklId: 1 },
      { malId: 1.5, simklId: 1 },
      { malId: 'abc', simklId: 1 },
      { malId: Number.MAX_SAFE_INTEGER + 1, simklId: 1 },
      { malId: 1, simklId: 0, animePlanetSlug: 'ok-slug' },
      { malId: 2, simklId: -5, animePlanetSlug: 'UPPER' },
      { malId: 3, simklId: 4, animePlanetSlug: 'bad_slug' },
      { malId: 4, simklId: 5, animePlanetSlug: 'a'.repeat(129) },
      { malId: 5, simklId: 6, animePlanetSlug: '' },
      { malId: 6, simklId: 7, animePlanetSlug: longSlug, ignored: true },
    ])
  );
  assert.deepStrictEqual([...mappings.bySimklId], [['4', [3]], ['5', [4]], ['6', [5]], ['7', [6]]]);
  assert.deepStrictEqual(mappings.byAnimePlanetSlug.get('ok-slug'), [1]);
  assert.deepStrictEqual(mappings.byAnimePlanetSlug.get(longSlug), [6]);
  assert.strictEqual(mappings.byAnimePlanetSlug.size, 2);
});

test('writeLocalMappingsFile validates strictly and round-trips cleanly', () => {
  const { readLocalMappingsFile, writeLocalMappingsFile } = require('../src/addon/localMappings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-lm-write-'));
  try {
    const rows = [
      { malId: 1, simklId: 12 },
      { malId: 2, animePlanetSlug: 'cowboy-bebop' },
    ];
    const saved = writeLocalMappingsFile(dir, rows);
    assert.deepStrictEqual(saved, rows);
    assert.deepStrictEqual(readLocalMappingsFile(dir), rows);
    assert.throws(() => writeLocalMappingsFile(dir, [{ malId: 0, simklId: 1 }]), /malId/);
    assert.throws(() => writeLocalMappingsFile(dir, [{ malId: 1 }]), /needs simklId or animePlanetSlug/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
