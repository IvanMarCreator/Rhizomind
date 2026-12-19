import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { expect, test } from 'vitest';
import { assertGraphBinary, assertResources, resources } from './package.ts';

const html = '<html><head><title>graph</title></head><body></body></html>';
const frame = '<html><head></head><body><script src="index.js"></script></body></html>';
const hook = 'window.__TAURI_ISOLATION_HOOK__ = filter';
const injected = '<script nonce="__TAURI_SCRIPT_NONCE__">window.__TAURI_ISOLATION_HOOK__()</script>';
const assets = [
  ['/index.html', html],
  ['/assets/demo.js', 'const x = 1'],
  ['/assets/demo.css', 'body {}'],
  ['/index.js', hook],
  ['/index.html', frame.replace('<head>', '<head>' + injected).replace(' src="index.js">', '>' + hook)],
] as const;

// Минимальная секция данных PE32+ без кода. Строки таблицы указывают
// на виртуальные адреса внутри образа, смещение секции можно менять.
function fixture(files: readonly (readonly [string, string])[], start = 512) {
  const data = Buffer.alloc(start + 4096);
  data.write('MZ');
  data.writeUInt32LE(128, 60);
  data.write('PE\0\0', 128);
  data.writeUInt16LE(0x8664, 132);
  data.writeUInt16LE(1, 134);
  data.writeUInt16LE(240, 148);
  data.writeUInt16LE(0x20b, 152);
  data.writeBigUInt64LE(0x140000000n, 176);
  data.writeUInt32LE(12288, 208); // SizeOfImage
  data.write('.rdata', 392);
  data.writeUInt32LE(4096, 400);
  data.writeUInt32LE(8192, 404);
  data.writeUInt32LE(4096, 408);
  data.writeUInt32LE(start, 412);
  data.writeUInt32LE(0x40000040, 428);
  data.write('RHIZOMIND_GRAPH_BENCHMARK', start);
  let offset = start + 512;
  let row = start + 64;
  for (const [index, [name, text]] of files.entries()) {
    if (index === 3) row += 32; // другая таблица для isolation
    for (const bytes of [Buffer.from(name), brotliCompressSync(Buffer.from(text))]) {
      data.writeBigUInt64LE(0x140002000n + BigInt(offset - start), row);
      data.writeBigUInt64LE(BigInt(bytes.length), row + 8);
      bytes.copy(data, offset);
      offset += bytes.length;
      row += 16;
    }
  }
  return data;
}

test('graphArchive — замена EXE после проверки не меняет эталон для распаковки', () => {
  const tmp = path.resolve(import.meta.dirname, '../../scratchpad/graph04-tools');
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(path.join(tmp, 'rebuild-'));
  try {
    const file = path.join(dir, 'release.bin');
    writeFileSync(file, fixture(assets));
    const checked = readFileSync(file);
    assertGraphBinary(checked, false);
    assertGraphBinary(readFileSync(file), false, checked);
    writeFileSync(file, fixture(assets, 1024)); // новый образ с теми же метками и ресурсами
    const replaced = readFileSync(file);
    assertGraphBinary(replaced, false);
    expect(() => assertGraphBinary(replaced, false, checked)).toThrow(/EXE/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('graphEmbedded — прежние имена, каталоги и метки не скрывают подмену в EXE', () => {
  const tmp = path.resolve(import.meta.dirname, '../../scratchpad/graph04-tools');
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(path.join(tmp, 'embedded-'));
  try {
    const ui = path.join(dir, 'ui');
    const isolation = path.join(dir, 'isolation');
    mkdirSync(path.join(ui, 'assets'), { recursive: true });
    mkdirSync(isolation);
    writeFileSync(path.join(ui, 'index.html'), html);
    writeFileSync(path.join(ui, 'assets/demo.js'), assets[1][1]);
    writeFileSync(path.join(ui, 'assets/demo.css'), assets[2][1]);
    writeFileSync(path.join(isolation, 'index.js'), hook);
    writeFileSync(path.join(isolation, 'index.html'), frame);
    const checked = resources(ui, isolation, fixture(assets));
    assertResources(checked, ui, isolation, fixture([assets[2], assets[0], assets[1], assets[4], assets[3]], 1024));
    const stale = fixture(assets.map(([name, text]) => [name, text.replace('x = 1', 'x = 2')]));
    assertGraphBinary(stale, false);
    expect(() => assertResources(checked, ui, isolation, stale)).toThrow(/ресурс/);
    const changedFrame = fixture(assets.map(([name, text]) => [name, text.replace('HOOK__()', 'HOOK__(1)')]));
    expect(() => assertResources(checked, ui, isolation, changedFrame)).toThrow(/ресурс/);
    expect(() => resources(ui, isolation, fixture(assets.slice(1)))).toThrow(/ресурс/);
    expect(() => resources(ui, isolation, fixture([...assets, ['/extra.js', 'test']]))).toThrow(/ресурс/);
    expect(() => resources(ui, isolation, fixture([...assets.slice(0, 4), assets[0]]))).toThrow(/ресурс/);
    const swapped = fixture([assets[4], assets[1], assets[2], assets[3], assets[0]]);
    expect.soft(() => assertResources(checked, ui, isolation, swapped)).toThrow(/ресурс/);
    const oversized = fixture([...assets, ['/extra.js', 'x'.repeat(4 * 1024 * 1024 + 1)]]);
    expect.soft(() => resources(ui, isolation, oversized)).toThrow(/ресурс/);
    for (const size of [0n, 1n, 4096n]) {
      const partial = fixture([...assets, ['/extra.js', 'unreadable']]);
      const first = 512 + 64;
      const last = first + 6 * 32;
      partial.writeBigUInt64LE(size, last + 24);
      expect.soft(() => resources(ui, isolation, partial)).toThrow(/ресурс/);
      partial.copy(partial, first - 32, last, last + 32);
      partial.fill(0, last, last + 32);
      expect.soft(() => resources(ui, isolation, partial)).toThrow(/ресурс/);
    }
    const padding = fixture(assets);
    padding.writeUInt32LE(32, 400); // данные вне VirtualSize
    expect.soft(() => resources(ui, isolation, padding)).toThrow(/ресурс/);
    for (const field of [208, 428]) {
      const damaged = fixture(assets);
      damaged.writeUInt32LE(0, field); // пустой образ либо отсутствие прав чтения
      expect.soft(() => resources(ui, isolation, damaged)).toThrow(/ресурс/);
    }
    expect(() => assertResources(resources(ui, isolation), ui, isolation, fixture(assets))).toThrow(/ресурс/);
  } finally {
    rmSync(dir, { recursive: true });
  }
}, 60_000);
