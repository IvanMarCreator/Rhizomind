// Только автономная Windows x64 сборка. Оконный тест оставляет список
// проверенных ресурсов за пределами frontend, после всех проверок окна.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { canPackage, isGraphBuild, isWebdriverBuild } from '../package-portable/build-kind.ts';
import { graphBuildOptions } from './build.ts';
import { embeddedResources } from './embedded.ts';

const root = path.resolve(import.meta.dirname, '../..');
const release = graphBuildOptions(false).targetDir;
const testBuild = graphBuildOptions(true).targetDir;
const output = path.join(root, 'dist-release');
const license = path.join(root, 'LICENSE');
const exeName = 'rhizomind-graph-benchmark.exe';
const zipName = 'rhizomind-graph-benchmark-windows-x64.zip';
const zip = path.join(output, zipName);
const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const sha256 = (source: string | Buffer) => createHash('sha256')
  .update(typeof source === 'string' ? readFileSync(source) : source).digest('hex');
const checksum = (file: string) => sha256(file) + '  ' + zipName + '\n';

export const checkedManifest = path.join(testBuild, 'checked-resources.json');

export function resources(frontend = path.join(testBuild, 'frontend'), isolation = path.join(root, 'src-isolation'), binary?: Buffer): string {
  const files = new Map<string, Buffer>();
  function walk(dir: string, prefix: string) {
    if (!lstatSync(dir).isDirectory()) throw new Error('Нужна папка ресурсов стенда');
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const name = prefix + '/' + entry.name;
      if (entry.isDirectory()) walk(file, name);
      else if (entry.isFile()) files.set(name, readFileSync(file));
      else throw new Error('Недопустимая ссылка среди ресурсов стенда');
    }
  }
  walk(frontend, 'frontend');
  // Tauri встраивает каталог isolation целиком. Даже незагружаемые тесты
  // попали бы в EXE вместе с фильтром.
  if (readdirSync(isolation).sort().join('/') !== 'index.html/index.js') {
    throw new Error('В ресурсах isolation разрешены только index.html и index.js');
  }
  walk(isolation, 'src-isolation');
  for (const name of ['frontend/index.html', 'src-isolation/index.html', 'src-isolation/index.js']) {
    if (!files.has(name)) throw new Error('Нет обязательного ресурса ' + name);
  }
  if (binary) {
    for (const [name, data] of embeddedResources(binary, files)) files.set('embedded/' + name, data);
  }
  const entries = Array.from(files, ([name, data]) => [name, sha256(data)] as const);
  return JSON.stringify(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

export function assertResources(checked: string, frontend?: string, isolation?: string, binary?: Buffer) {
  if (resources(frontend, isolation, binary) !== checked) {
    throw new Error('Изменился состав или SHA-256 ресурсов. Повторите оконные проверки.');
  }
}

export function assertGraphBinary(binary: Buffer, webdriver: boolean, checked?: Buffer) {
  if (binary.includes('.test.ts') || binary.includes('.test.js')) {
    throw new Error('В исполняемый файл встроен тестовый сценарий');
  }
  const valid = webdriver ? isGraphBuild(binary) && isWebdriverBuild(binary) : canPackage(binary, 'graph');
  if (!valid) throw new Error('Неверные метки стенда и WebDriver');
  if (checked && sha256(binary) !== sha256(checked)) throw new Error('Не совпал SHA-256 распакованного EXE');
}

function verifyBuilds() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Нужна Windows x64');
  const checked = readFileSync(checkedManifest, 'utf8');
  function verify(target: string) {
    const binary = readFileSync(path.join(target, 'release', 'rhizomind.exe'));
    assertGraphBinary(binary, target === testBuild);
    assertResources(checked, path.join(target, 'frontend'), undefined, binary);
    return binary;
  }
  verify(testBuild);
  // При параллельной пересборке путь уже может указывать на другой EXE.
  return verify(release);
}

function unpack(archive: string, dir: string, checked: Buffer) {
  const files = execFileSync(tar, ['-tf', archive], { encoding: 'utf8' }).trimEnd().split(/\r?\n/);
  if (files.length !== 2 || !files.includes(exeName) || !files.includes('LICENSE.txt')) {
    throw new Error('В архиве допустимы только автономный EXE и LICENSE.txt');
  }
  mkdirSync(dir);
  execFileSync(tar, ['-xf', archive, '-C', dir]);
  const exe = path.join(dir, exeName);
  const text = path.join(dir, 'LICENSE.txt');
  if (!lstatSync(exe).isFile() || !lstatSync(text).isFile() || sha256(text) !== sha256(license)) {
    throw new Error('Неверный тип распакованных файлов или SHA-256 лицензии');
  }
  assertGraphBinary(readFileSync(exe), false, checked);
  return exe;
}

/** Для проверки следов повторно проверяем сумму и запускаем именно распакованный файл. */
export function unpackCheckedGraph(dir: string) {
  const checked = verifyBuilds();
  if (readFileSync(zip + '.sha256', 'utf8') !== checksum(zip)) throw new Error('Не совпал SHA-256 архива');
  return unpack(zip, dir, checked);
}

if (import.meta.main) {
  const checked = verifyBuilds();
  mkdirSync(output, { recursive: true });
  const workDir = path.join(root, 'scratchpad', 'graph04-tools');
  mkdirSync(workDir, { recursive: true });
  const staging = mkdtempSync(path.join(workDir, 'package-'));
  try {
    const candidate = path.join(staging, zipName);
    writeFileSync(path.join(staging, exeName), checked);
    copyFileSync(license, path.join(staging, 'LICENSE.txt'));
    execFileSync(tar, ['-a', '-c', '-f', candidate, '-C', staging, exeName, 'LICENSE.txt']);
    unpack(candidate, path.join(staging, 'unpacked'), checked);
    const sum = checksum(candidate);
    writeFileSync(candidate + '.sha256', sum);
    renameSync(candidate, zip);
    renameSync(candidate + '.sha256', zip + '.sha256');
    console.log('graph:package — ' + path.relative(root, zip) + '\n' + sum);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
