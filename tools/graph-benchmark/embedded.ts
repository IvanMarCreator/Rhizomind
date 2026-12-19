// Текущий формат Tauri 2 под Windows x64. tauri-codegen/embedded_assets.rs
// создаёт phf_map! из пар (&str, &[u8]). Каждая ссылка состоит из адреса
// в образе и длины. Смещения файлов, порядок строк и адрес загрузки меняются.
import { createRequire } from 'node:module';
import { brotliDecompressSync } from 'node:zlib';

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Неверный формат, состав или содержимое встроенных ресурсов стенда');
}

function readOnlyData(binary: Buffer) {
  check(binary.length >= 64 && binary.toString('latin1', 0, 2) === 'MZ');
  const pe = binary.readUInt32LE(60);
  const optional = pe + 24;
  check(optional + 60 <= binary.length && binary.toString('latin1', pe, pe + 4) === 'PE\0\0'
    && binary.readUInt16LE(pe + 4) === 0x8664 && binary.readUInt16LE(optional) === 0x20b);
  const base = Number(binary.readBigUInt64LE(optional + 24));
  const table = optional + binary.readUInt16LE(pe + 20);
  const count = binary.readUInt16LE(pe + 6);
  check(count <= 96 && table >= optional + 60 && table + count * 40 <= binary.length);
  const sections = Array.from({ length: count }, (_, i) => table + i * 40)
    .filter((s) => binary.toString('latin1', s, s + 8) === '.rdata\0\0');
  const section = sections[0];
  check(sections.length === 1 && section !== undefined);
  const rva = binary.readUInt32LE(section + 12);
  const address = base + rva;
  const virtual = binary.readUInt32LE(section + 8);
  const raw = binary.readUInt32LE(section + 16);
  const start = binary.readUInt32LE(section + 20);
  check(binary.readUInt32LE(section + 36) & 0x40000000); // IMAGE_SCN_MEM_READ
  check(start >= table + count * 40 && start + raw <= binary.length &&
    rva + virtual <= binary.readUInt32LE(optional + 56) && Number.isSafeInteger(address + virtual));
  return { bytes: binary.subarray(start, start + Math.min(raw, virtual)), address };
}

// Тот же разбор HTML5, что для входа Tauri. В jsdom по умолчанию
// запрещены и исполнение скриптов, и загрузка внешних ресурсов.
function normalize(html: Buffer) {
  const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
    JSDOM: new (text: string) => { serialize(): string; window: { close(): void } };
  };
  const dom = new JSDOM(html.toString('utf8'));
  try { return dom.serialize(); } finally { dom.window.close(); }
}

/** Читаем только EXE. В tauri-codegen-assets могут лежать файлы прошлых сборок. */
export function embeddedResources(binary: Buffer, sources: ReadonlyMap<string, Buffer>): Map<string, Buffer> {
  const { bytes, address } = readOnlyData(binary);
  const value = (at: number) => Number(bytes.readBigUInt64LE(at));
  function slice(at: number) {
    const offset = value(at) - address;
    if (offset < 0 || offset >= bytes.length) return;
    const size = value(at + 8);
    if (size > 0 && offset + size <= bytes.length) return bytes.subarray(offset, offset + size);
  }
  const frame = sources.get('src-isolation/index.html');
  const filter = sources.get('src-isolation/index.js');
  const page = sources.get('frontend/index.html');
  check(sources.size === 5 && frame && filter && page);
  const mainHtml = Buffer.from(normalize(page));
  const sourceFrame = normalize(frame);
  const tag = '<script src="index.js"></script>';
  check(sourceFrame.includes(tag));
  const frameHtml = sourceFrame.replace(tag, () => '<script>' + filter.toString('utf8') + '</script>');
  const tables: Map<string, Buffer>[] = [];
  let previous = -1;
  for (let at = 0; at + 32 <= bytes.length; at += 8) {
    const key = slice(at);
    if (!key || key[0] !== 47 || key.length < 2) continue;
    const compressed = slice(at + 16);
    // У границ таблицы нельзя пропустить соседний путь с повреждёнными данными.
    const adjacent = previous + 32 === at;
    if (!compressed) {
      check(!adjacent);
      continue;
    }
    const path = key.toString('utf8');
    let data: Buffer;
    try {
      data = brotliDecompressSync(compressed, { maxOutputLength: 4 * 1024 * 1024 });
    } catch (error) {
      // Ссылки на два хеша CSP у /index.html и пары двухбайтовых
      // литералов Rust тоже выглядят как ссылки на короткие данные.
      if (!adjacent && compressed.length === 2 && (key.length === 2 || (path === '/index.html' && compressed.readUInt16LE() === 0))) continue;
      throw new Error('Не распакован встроенный ресурс стенда', { cause: error });
    }
    if (!adjacent) {
      check(at < 32 || slice(at - 32)?.[0] !== 47);
      tables.push(new Map());
    }
    previous = at;
    const table = tables.at(-1);
    check(table && !table.has(path));
    table.set(path, data);
  }
  // В каждой таблице есть свой /index.html. Принадлежность определяют
  // соседние записи той же таблицы, а не содержимое страницы.
  check(tables.length === 2);
  const found = new Map<string, Buffer>();
  for (const table of tables) {
    const isolation = table.has('/index.js');
    check(table.size === (isolation ? 2 : 3) && table.has('/index.html'));
    for (const [path, data] of table) {
      const name = (isolation ? 'src-isolation' : 'frontend') + path;
      if (name === 'src-isolation/index.html') {
        // В манифест попадут полные байты, включая вставленный Tauri скрипт.
        const html = data.toString('utf8');
        const script = /<head><script nonce="__TAURI_SCRIPT_NONCE__">([\s\S]+?)<\/script>/;
        check(script.exec(html)?.[1]?.includes('window.__TAURI_ISOLATION_HOOK__'));
        check(html.replace(script, '<head>') === frameHtml);
      } else {
        check((path === '/index.html' ? mainHtml : sources.get(name))?.equals(data));
      }
      found.set(name, data);
    }
  }
  check(found.size === sources.size);
  return found;
}
