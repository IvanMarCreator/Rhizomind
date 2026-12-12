//! Хранилище: контур, файлы и служебные данные (задача 1.2).
//!
//! Модуль — единственное место ядра, которое обращается к файлам хранилища.
//! Всё, что приходит от интерфейса, проходит один порядок проверки контура
//! ([`contour`], исследование крейтов — «Контур хранилища»):
//! 1. каждый компонент пути — [`check_component`]; служебная папка
//!    `.rhizomind` недоступна обычным командам (по ключу имени и коротким
//!    именам 8.3);
//! 2. корень канонизирован один раз в [`Vault::open`] (`dunce::canonicalize`);
//! 3. каждый промежуточный компонент и сам элемент — `symlink_metadata`:
//!    символическая ссылка или точка соединения NTFS → `outside_vault`;
//! 4. итоговый путь начинается с корня;
//! 5. после открытия — итоговый путь по дескриптору (против гонки
//!    «проверил — открыл»).
//!
//! Запись заметки атомарная (временный файл в `.rhizomind/tmp/` → замена),
//! с проверкой ожидаемой версии файла. Удаление — в корзину ОС; на томе без
//! корзины — безвозвратно и только после отдельного подтверждения
//! (инвариант 4). Служебные данные — `.rhizomind/settings.json`
//! ([`SettingsFile`]) и `.rhizomind/workspace.json`.
//!
//! **Дата создания заметки** — источник «самой старой» заметки при
//! дубликатах имён (С3.4, [`NoteRef::created_ms`]). Берётся из файловой
//! системы, поэтому атомарная запись её сохраняет: на Windows замена через
//! `ReplaceFileW` (сохраняет дату создания заменяемого файла). На Linux
//! времени создания не задать — дата создания после записи может
//! сдвинуться; на macOS перенос даты создания (`setattrlist`) пока не
//! сделан. Это известное ограничение до перехода на эти ОС (ADR 0006,
//! уточнение 25.10.2026).

#[cfg(target_os = "linux")]
#[path = "anchored/linux.rs"]
mod anchored;
#[cfg(windows)]
#[path = "anchored/windows.rs"]
mod anchored;
pub(crate) mod atomic;
mod attachment;
mod clipboard_path;
mod contour;
#[cfg(any(windows, target_os = "linux"))]
mod copy;
mod embed;
pub(crate) mod fsops;
mod local_time;
mod settings;
mod templates;
mod text;

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::commands::{
    CoreError, CoreResult, EntryKind, ErrorCode, FileVersion, NameCheck, NameProblem,
    NoteReadResponse, NoteWriteResponse, ReadOnlyReason, RelinkFailureReason, Settings,
    TrashOutcome, TreeEntry, VaultPath, Workspace,
};

pub(crate) use attachment::AttachmentInput;
pub use contour::{SERVICE_DIR, check_component, is_service_dir};
pub use settings::{SETTINGS_FORMAT_VERSION, SettingsFile};

use crate::own_writes::OwnWrites;
use contour::Contour;

/// Временные файлы атомарной записи — `.rhizomind/tmp/`.
const TMP_DIR: &str = "tmp";
/// Настройки хранилища — `.rhizomind/settings.json`.
const SETTINGS_FILE: &str = "settings.json";
/// Раскладка окна — `.rhizomind/workspace.json`.
const WORKSPACE_FILE: &str = "workspace.json";
/// Журнал двухшаговой смены регистра — `.rhizomind/rename.json`.
const RENAME_JOURNAL: &str = "rename.json";
/// Попыток записи, если файл менялся снаружи во время подготовки.
const WRITE_ATTEMPTS: usize = 3;
/// Служебный файл больше этого не читается (правка руками) — значения по
/// умолчанию.
const MAX_SERVICE_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// Заметка в списке, по которому разрешаются ссылки и идёт быстрый переход.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteRef {
    /// Путь заметки (с `.md`).
    pub path: VaultPath,
    /// Дата создания файла, миллисекунды UTC — для выбора самой старой
    /// заметки при дубликатах имён.
    pub created_ms: i64,
}

/// Заметка с размером и датой изменения из обхода папки
/// ([`Vault::note_stats`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteStat {
    /// Путь и дата создания — как в [`Vault::notes`].
    pub note: NoteRef,
    /// Размер файла, байт.
    pub size: u64,
    /// Дата изменения, мс UTC.
    pub modified_ms: i64,
}

/// Почему корзина ОС не приняла элемент.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrashFailure {
    /// На томе нет корзины (флешка, сетевая папка).
    NoTrash,
    /// Корзина есть, но не приняла элемент.
    Failed,
}

/// Удаление в корзину ОС по абсолютному пути (подменяется в тестах).
pub type TrashBackend = Box<dyn Fn(&Path) -> Result<(), TrashFailure> + Send + Sync + 'static>;

/// Зависимости хранилища — передаются при открытии ([`Vault::open_with`]),
/// а не сеттерами после него (ревью 1.2, задача 1.7).
#[derive(Default)]
pub struct OpenOptions {
    /// Журнал своих записей — общий с наблюдателем за папкой
    /// (`crate::own_writes`). Хранилище записывает в него хэш и размер
    /// новой версии **до** замены файла.
    pub own_writes: OwnWrites,
    /// Корзина; `None` — корзина ОС (`fsops::os_trash`). Подменяется в тестах.
    pub trash: Option<TrashBackend>,
}

/// Открытое хранилище: корень и операции над файлами внутри контура.
///
/// Все методы принимают пути [`VaultPath`] от интерфейса как есть и сами
/// проверяют их компоненты; пределы длины уже проверены слоем команд.
/// Методы блокируют поток (диск, корзина) — команды вызывают их вне
/// главного потока.
pub struct Vault {
    contour: Contour,
    /// Имя 8.3 самого корня, полученное от Windows при открытии хранилища.
    clipboard_short_root: Option<PathBuf>,
    /// `.rhizomind/` — канонический путь, проверен при открытии.
    service: PathBuf,
    /// Свои записи — общий журнал с наблюдателем за папкой.
    own_writes: OwnWrites,
    /// Подменённая корзина (тесты); `None` — корзина ОС.
    trash_backend: Option<TrashBackend>,
}

impl std::fmt::Debug for Vault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Vault")
            .field("root", &self.contour.root())
            .finish_non_exhaustive()
    }
}

impl Vault {
    /// Создаёт папку нового хранилища `parent/name` (не существующую).
    /// Имя уже проверено правилами имён и [`check_component`]; возвращает
    /// путь к созданной папке. `.rhizomind/` создаёт [`Vault::open`].
    pub fn create(parent: &Path, name: &str) -> CoreResult<PathBuf> {
        check_component(name)?;
        let parent = dunce::canonicalize(parent).map_err(|_| unavailable())?;
        let target = parent.join(name);
        std::fs::create_dir(&target).map_err(io_error)?;
        dunce::canonicalize(&target).map_err(io_error)
    }

    /// Папка для «Открыть папку как хранилище» (задача 2.8в): не служебная
    /// папка `.rhizomind` и не папка внутри неё (иначе `nested_vault`);
    /// папка внутри другого хранилища допустима. Канонизирует путь; папки
    /// нет — `vault_unavailable`.
    pub fn check_open_root(root: &Path) -> CoreResult<PathBuf> {
        let root = dunce::canonicalize(root).map_err(|_| unavailable())?;
        if is_inside_service_dir(&root) {
            return Err(CoreError::new(ErrorCode::NestedVault));
        }
        Ok(root)
    }

    /// Проверяет родительскую папку нового хранилища (задача 2.8б):
    /// существует и это папка (иначе `vault_unavailable`); ни она, ни её
    /// предки не хранилище (нет служебной папки `.rhizomind/`), не служебная
    /// папка и не лежат внутри известного хранилища `known_roots` (иначе
    /// `nested_vault`). Возвращает канонический путь.
    pub fn check_parent(parent: &Path, known_roots: &[PathBuf]) -> CoreResult<PathBuf> {
        if !parent.is_absolute() {
            return Err(CoreError::new(ErrorCode::InvalidPath));
        }
        let parent = dunce::canonicalize(parent).map_err(|_| unavailable())?;
        if !std::fs::metadata(&parent)
            .map_err(|_| unavailable())?
            .is_dir()
        {
            return Err(unavailable());
        }
        let nested = || CoreError::new(ErrorCode::NestedVault);
        if is_inside_service_dir(&parent) {
            return Err(nested());
        }
        for ancestor in parent.ancestors() {
            if ancestor.join(SERVICE_DIR).is_dir() {
                return Err(nested());
            }
        }
        for root in known_roots {
            let root = dunce::canonicalize(root).unwrap_or_else(|_| root.clone());
            if parent.starts_with(&root) {
                return Err(nested());
            }
        }
        Ok(parent)
    }

    /// Открывает папку как хранилище: канонизирует корень, создаёт
    /// `.rhizomind/` и `.rhizomind/tmp/`, убирает остатки временных файлов.
    /// Служебная папка или её `tmp` — ссылка (в том числе точка соединения)
    /// → `outside_vault`: запись через них ушла бы за контур.
    pub fn open(root: &Path) -> CoreResult<Self> {
        Self::open_with(root, OpenOptions::default())
    }

    /// [`Vault::open`] с зависимостями: общий журнал своих записей и корзина.
    pub fn open_with(root: &Path, options: OpenOptions) -> CoreResult<Self> {
        let root = dunce::canonicalize(root).map_err(|_| unavailable())?;
        if !std::fs::metadata(&root)
            .map_err(|_| unavailable())?
            .is_dir()
        {
            return Err(unavailable());
        }
        let contour = Contour::new(root.clone());
        let service = root.join(SERVICE_DIR);
        for dir in [service.clone(), service.join(TMP_DIR)] {
            match std::fs::symlink_metadata(&dir) {
                Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                    return Err(contour::outside_vault());
                }
                Ok(_) => {}
                Err(_) => std::fs::create_dir(&dir).map_err(io_error)?,
            }
            let handle = contour::open_dir(&dir).map_err(io_error)?;
            contour.check_opened(&handle, &dir, true)?;
        }
        #[cfg(windows)]
        let clipboard_short_root = contour::short_root_name(&root).filter(|short| short != &root);
        #[cfg(not(windows))]
        let clipboard_short_root = None;
        let vault = Self {
            contour,
            clipboard_short_root,
            service,
            own_writes: options.own_writes,
            trash_backend: options.trash,
        };
        vault.finish_interrupted_rename();
        vault.recover_tmp();
        Ok(vault)
    }

    /// Корень хранилища (канонический).
    pub fn root(&self) -> &Path {
        self.contour.root()
    }

    /// Разбирает остатки в `.rhizomind/tmp/` после аварийного завершения.
    /// Текст заметки (`.note-*`, в том числе резервная копия замены) не
    /// удаляется молча: он переносится в корень хранилища заметкой
    /// «Восстановлено ГГГГ-ММ-ДД ЧЧ-ММ.md» — к какой заметке он относился,
    /// по временному файлу не узнать, а потерять несохранённый ввод хуже,
    /// чем показать лишнюю заметку. Остатки служебных файлов удаляются.
    fn recover_tmp(&self) {
        let Ok(entries) = std::fs::read_dir(self.tmp_dir()) else {
            return;
        };
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            if !name.starts_with(atomic::NOTE_PREFIX) {
                let _ = std::fs::remove_file(&path);
                continue;
            }
            if entry.metadata().is_ok_and(|m| m.len() == 0) {
                let _ = std::fs::remove_file(&path);
                continue;
            }
            let modified = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or_else(|_| std::time::SystemTime::now());
            let stamp = local_time::minute_stamp(modified);
            for attempt in 1..=1000u32 {
                let file_name = if attempt == 1 {
                    format!("Восстановлено {stamp}.md")
                } else {
                    format!("Восстановлено {stamp} {attempt}.md")
                };
                if self
                    .sibling_taken(self.root(), &file_name, None)
                    .unwrap_or(true)
                {
                    continue;
                }
                match fsops::rename_noreplace(&path, &self.root().join(&file_name)) {
                    Ok(()) => break,
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(_) => break,
                }
            }
        }
    }

    /// Доводит до конца смену только регистра, прерванную между двумя
    /// шагами (журнал `.rhizomind/rename.json`): элемент под промежуточным
    /// именем получает новое имя, а если оно занято — прежнее.
    fn finish_interrupted_rename(&self) {
        let journal = self.service.join(RENAME_JOURNAL);
        let Ok(Some(bytes)) = self
            .read_service_file(RENAME_JOURNAL)
            .map(ServiceRead::bytes)
        else {
            return;
        };
        if let Ok(entry) = serde_json::from_slice::<fsops::RenameJournal>(&bytes)
            && let (Ok(step), Ok(to), Ok(from)) = (
                self.contour.resolve(&entry.step),
                self.contour.resolve(&entry.to),
                self.contour.resolve(&entry.from),
            )
            && std::fs::symlink_metadata(&step).is_ok()
            && fsops::rename_noreplace(&step, &to).is_err()
        {
            let _ = fsops::rename_noreplace(&step, &from);
        }
        let _ = std::fs::remove_file(journal);
    }

    /// Временный файл в `.rhizomind/tmp/`, проверенный по дескриптору до
    /// записи байтов.
    fn temp(&self, kind: atomic::Kind, bytes: &[u8]) -> CoreResult<tempfile::TempPath> {
        let tmp = self.tmp_dir();
        let inside =
            |file: &File, path: &Path| self.contour.check_opened_in(file, path, &tmp).is_ok();
        atomic::write_temp(&tmp, kind, bytes, &inside).map_err(io_error)
    }

    fn tmp_dir(&self) -> PathBuf {
        self.service.join(TMP_DIR)
    }

    /// Все папки и файлы хранилища, кроме `.rhizomind/` и имён с точки в
    /// начале. Плоский список; дерево и сортировку строит интерфейс.
    /// Символические ссылки и точки соединения не показываются и не
    /// обходятся; имена, к которым нельзя обратиться командой (не UTF-8, не
    /// проходят [`check_component`]), тоже не показываются.
    pub fn tree(&self) -> CoreResult<Vec<TreeEntry>> {
        let mut entries = Vec::new();
        self.walk(self.root(), &mut Vec::new(), &mut |path, kind, _| {
            entries.push(TreeEntry { path, kind });
        })?;
        Ok(entries)
    }

    /// Все заметки хранилища с датой создания — для модулей `links` и
    /// `switcher`. «Самая старая» из заметок с одним именем — с наименьшей
    /// `created_ms`; при равной дате — первая по пути в естественном
    /// алфавитном порядке (С3.4). ФС без даты создания — дата изменения.
    pub fn notes(&self) -> CoreResult<Vec<NoteRef>> {
        let mut notes = Vec::new();
        self.walk(self.root(), &mut Vec::new(), &mut |path, kind, entry| {
            if kind == EntryKind::Note {
                let created_ms = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.created().or_else(|_| m.modified()).ok())
                    .map(millis)
                    .unwrap_or(0);
                notes.push(NoteRef { path, created_ms });
            }
        })?;
        Ok(notes)
    }

    /// Заметки с размером и датой изменения из обхода папки — сверка
    /// индекса при открытии без чтения файлов (задача 0.2-1.3). Размер и
    /// дата — те же, что у версии [`Self::read_note`]; файлы не открываются.
    pub fn note_stats(&self) -> CoreResult<Vec<NoteStat>> {
        let mut notes = Vec::new();
        self.walk(self.root(), &mut Vec::new(), &mut |path, kind, entry| {
            if kind != EntryKind::Note {
                return;
            }
            let Ok(meta) = entry.metadata() else {
                // Заметку удалили во время обхода.
                return;
            };
            let created_ms = meta
                .created()
                .or_else(|_| meta.modified())
                .map(millis)
                .unwrap_or(0);
            notes.push(NoteStat {
                note: NoteRef { path, created_ms },
                size: meta.len(),
                modified_ms: meta.modified().map(millis).unwrap_or(0),
            });
        })?;
        Ok(notes)
    }

    /// Обход видимых элементов в глубину, без перехода по ссылкам.
    fn walk(
        &self,
        dir: &Path,
        prefix: &mut Vec<String>,
        visit: &mut dyn FnMut(VaultPath, EntryKind, &std::fs::DirEntry),
    ) -> CoreResult<()> {
        if prefix.len() >= crate::commands::limits::MAX_PATH_COMPONENTS {
            return Ok(());
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            // Папку удалили во время обхода или нет прав — пропускается.
            return if prefix.is_empty() {
                Err(unavailable())
            } else {
                Ok(())
            };
        };
        for entry in entries.flatten() {
            let Some((name, file_type)) = fsops::visible(&entry) else {
                continue;
            };
            prefix.push(name);
            let path = VaultPath::from_components(prefix.iter().cloned());
            if file_type.is_dir() {
                visit(path, EntryKind::Folder, &entry);
                self.walk(&entry.path(), prefix, visit)?;
            } else {
                let name = prefix.last().map(String::as_str).unwrap_or_default();
                let kind = if crate::names::is_note(name) {
                    EntryKind::Note
                } else {
                    EntryKind::Attachment
                };
                visit(path, kind, &entry);
            }
            prefix.pop();
        }
        Ok(())
    }

    /// Читает заметку: текст без BOM с переносами `\n`, версию файла.
    /// Больше лимита из настроек или не UTF-8 — только чтение.
    pub fn read_note(&self, path: &VaultPath) -> CoreResult<NoteReadResponse> {
        let abs = self.contour.resolve(path)?;
        require_note_name(path)?;
        let limit = self.read_settings()?.max_edit_size_bytes;
        if let Some(version) = self.huge_note_version(&abs)? {
            // Больше жёсткого потолка: текст не читается целиком (контракт —
            // пустой текст, только чтение).
            return Ok(NoteReadResponse {
                text: String::new(),
                version,
                read_only: Some(ReadOnlyReason::TooLarge { limit_bytes: limit }),
            });
        }
        let (bytes, version) = self.read_existing_note(&abs)?;
        let decoded = text::decode(&bytes);
        let read_only = if decoded.invalid_utf8 {
            Some(ReadOnlyReason::InvalidUtf8)
        } else if version.size > limit {
            Some(ReadOnlyReason::TooLarge { limit_bytes: limit })
        } else {
            None
        };
        Ok(NoteReadResponse {
            text: decoded.text,
            version,
            read_only,
        })
    }

    /// Текущий текст для поисковой выдачи. Для просмотра строки не нужны
    /// настройки редактирования или хэш для будущего сохранения заметки.
    pub(crate) fn read_search_text(&self, path: &VaultPath) -> CoreResult<String> {
        let abs = self.contour.resolve(path)?;
        require_note_name(path)?;
        let mut options = File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
            options.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
        }
        let file = options.open(&abs).map_err(io_error)?;
        contour::check_opened_at(&file, &abs)?;
        let meta = file.metadata().map_err(io_error)?;
        if !meta.is_file() {
            return Err(CoreError::new(ErrorCode::NotANote));
        }
        let limit = crate::commands::limits::MAX_NOTE_BYTES;
        if meta.len() > limit {
            contour::check_opened_at(&file, &abs)?;
            return Ok(String::new());
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        (&file)
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        contour::check_opened_at(&file, &abs)?;
        // Между metadata и read файл мог вырасти.
        if bytes.len() as u64 > limit {
            return Ok(String::new());
        }
        Ok(text::decode(&bytes).text)
    }

    /// Текст, версия и дата создания одной изменившейся заметки, взятые из
    /// одного открытого файла. Хэш учитывает исходные BOM и переводы строк.
    pub(crate) fn read_index_text(
        &self,
        path: &VaultPath,
    ) -> CoreResult<(String, FileVersion, i64)> {
        self.read_index_with(path, crate::commands::limits::MAX_NOTE_BYTES, &mut || {})
    }

    fn read_index_with(
        &self,
        path: &VaultPath,
        limit: u64,
        after_read: &mut impl FnMut(),
    ) -> CoreResult<(String, FileVersion, i64)> {
        require_note_name(path)?;
        for _ in 0..WRITE_ATTEMPTS {
            let abs = self.contour.resolve(path)?;
            let mut file = File::open(&abs).map_err(io_error)?;
            contour::check_opened_at(&file, &abs)?;
            let before = file.metadata().map_err(io_error)?;
            if !before.is_file() {
                return Err(CoreError::new(ErrorCode::NotANote));
            }
            let mut bytes = Vec::new();
            let (hash, size) = if before.len() > limit {
                let mut hash = blake3::Hasher::new();
                let size = std::io::copy(&mut file, &mut hash).map_err(io_error)?;
                (hash.finalize(), size)
            } else {
                bytes.reserve(before.len() as usize);
                (&mut file)
                    .take(limit + 1)
                    .read_to_end(&mut bytes)
                    .map_err(io_error)?;
                (blake3::hash(&bytes), bytes.len() as u64)
            };
            after_read();
            contour::check_opened_at(&file, &abs)?;
            let current = file.metadata().map_err(io_error)?;
            if size != before.len()
                || size != current.len()
                || before.modified().ok() != current.modified().ok()
            {
                continue;
            }
            let version = FileVersion {
                hash: hash.to_hex().to_string(),
                size,
                modified_ms: current.modified().map(millis).unwrap_or(0),
            };
            let created = current
                .created()
                .or_else(|_| current.modified())
                .map(millis)
                .unwrap_or(0);
            return Ok((text::decode(&bytes).text, version, created));
        }
        Err(CoreError::new(ErrorCode::IoFailed))
    }

    /// Версия файла больше [`limits::MAX_NOTE_BYTES`] — хэш потоком, без
    /// чтения в память; файл меньше — `None`.
    fn huge_note_version(&self, abs: &Path) -> CoreResult<Option<FileVersion>> {
        let meta = std::fs::metadata(abs).map_err(io_error)?;
        if meta.is_dir() {
            return Err(CoreError::new(ErrorCode::NotANote));
        }
        if meta.len() <= crate::commands::limits::MAX_NOTE_BYTES {
            return Ok(None);
        }
        let file = File::open(abs).map_err(io_error)?;
        self.contour.check_opened(&file, abs, false)?;
        let mut hasher = blake3::Hasher::new();
        hasher.update_reader(&file).map_err(io_error)?;
        let meta = file.metadata().map_err(io_error)?;
        Ok(Some(FileVersion {
            hash: hasher.finalize().to_hex().to_string(),
            size: meta.len(),
            modified_ms: meta.modified().map(millis).unwrap_or(0),
        }))
    }

    /// Байты и версия существующей заметки; итоговый путь проверен по
    /// дескриптору. Папка — `not_a_note`, нет файла — `not_found`.
    fn read_existing_note(&self, abs: &Path) -> CoreResult<(Vec<u8>, FileVersion)> {
        let meta = std::fs::metadata(abs).map_err(io_error)?;
        if meta.is_dir() {
            return Err(CoreError::new(ErrorCode::NotANote));
        }
        let mut file = File::open(abs).map_err(io_error)?;
        self.contour.check_opened(&file, abs, false)?;
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.read_to_end(&mut bytes).map_err(io_error)?;
        let meta = file.metadata().map_err(io_error)?;
        let version = version_of(&bytes, &meta);
        Ok((bytes, version))
    }

    /// Журнал своих записей хранилища (общий с наблюдателем).
    pub fn own_writes(&self) -> &OwnWrites {
        &self.own_writes
    }

    /// Своя ли это недавняя запись ядра (путь, хэш и размер новой версии):
    /// событие о таком файле — не внешнее изменение.
    pub fn is_own_write(&self, path: &VaultPath, hash: &str, size: u64) -> bool {
        self.own_writes.contains(path, hash, size)
    }

    /// Версия файла заметки на диске (для события `note:changed`): хэш
    /// потоком, без чтения в память; итоговый путь проверен по дескриптору.
    pub fn file_version(&self, path: &VaultPath) -> CoreResult<FileVersion> {
        let abs = self.contour.resolve(path)?;
        require_note_name(path)?;
        let file = File::open(&abs).map_err(io_error)?;
        self.contour.check_opened(&file, &abs, false)?;
        let meta = file.metadata().map_err(io_error)?;
        if meta.is_dir() {
            return Err(CoreError::new(ErrorCode::NotANote));
        }
        let mut hasher = blake3::Hasher::new();
        let size = std::io::copy(&mut &file, &mut hasher).map_err(io_error)?;
        Ok(FileVersion {
            hash: hasher.finalize().to_hex().to_string(),
            size,
            modified_ms: meta.modified().map(millis).unwrap_or(0),
        })
    }

    /// Вид существующего элемента (для текста окна подтверждения
    /// удаления); `None` — нет или путь не проходит контур.
    pub fn entry_kind(&self, path: &VaultPath) -> Option<EntryKind> {
        let abs = self.contour.resolve(path).ok()?;
        let meta = std::fs::symlink_metadata(abs).ok()?;
        Some(if meta.is_dir() {
            EntryKind::Folder
        } else if path.file_name().is_some_and(crate::names::is_note) {
            EntryKind::Note
        } else {
            EntryKind::Attachment
        })
    }

    /// Дата создания заметки (миллисекунды UTC; ФС без даты создания — дата
    /// изменения), как в [`Vault::notes`]; `None` — элемента нет, это не
    /// заметка или путь не проходит контур. Для индекса заметок после
    /// события наблюдателя.
    pub fn note_created_ms(&self, path: &VaultPath) -> Option<i64> {
        if !path.file_name().is_some_and(crate::names::is_note) {
            return None;
        }
        let abs = self.contour.resolve(path).ok()?;
        let meta = std::fs::symlink_metadata(abs).ok()?;
        if !meta.is_file() {
            return None;
        }
        Some(
            meta.created()
                .or_else(|_| meta.modified())
                .map(millis)
                .unwrap_or(0),
        )
    }

    /// Записывает заметку атомарно по правилу «байт в байт»
    /// (`commands::note`): BOM и переносы — из файла на диске; текст после
    /// приведения совпадает с диском — файл не пишется. Содержимое на диске
    /// (хэш и размер) не равно `expected` — изменения снаружи не затираются:
    /// версия с диска сохраняется копией рядом, текст из редактора — в
    /// заметку (`conflict_saved`, С3.6). Только дата изменения на диске
    /// другая — не конфликт. Файла нет — `not_found`. Дата создания
    /// сохраняется (см. описание модуля).
    pub fn write_note(
        &self,
        path: &VaultPath,
        text: &str,
        expected: &FileVersion,
    ) -> CoreResult<NoteWriteResponse> {
        let abs = self.contour.resolve(path)?;
        require_note_name(path)?;
        let mut copied: Vec<String> = Vec::new();
        let mut copy_path: Option<VaultPath> = None;
        for _ in 0..WRITE_ATTEMPTS {
            // Файл больше жёсткого потолка открыт только для чтения и в
            // память не читается — ни для сравнения, ни для копии конфликта.
            if std::fs::metadata(&abs).map_err(io_error)?.len()
                > crate::commands::limits::MAX_NOTE_BYTES
            {
                return Err(CoreError::new(ErrorCode::ReadOnly));
            }
            let (disk, disk_version) = self.read_existing_note(&abs)?;
            let decoded = text::decode(&disk);
            let same_content =
                disk_version.hash == expected.hash && disk_version.size == expected.size;
            if decoded.invalid_utf8 && same_content {
                return Err(CoreError::new(ErrorCode::ReadOnly));
            }
            if !decoded.invalid_utf8 && decoded.text == text::normalize(text) {
                return Ok(respond(disk_version, copy_path));
            }
            if !same_content && !copied.contains(&disk_version.hash) {
                // Сначала копия версии с диска, потом замена: версия с диска
                // не теряется ни при каком сбое.
                copy_path = Some(self.save_conflict_copy(path, &abs, &disk, &disk_version)?);
                copied.push(disk_version.hash.clone());
            }
            let bytes = text::Format::of(&disk).encode(text);
            let temp = self.temp(atomic::Kind::Note, &bytes)?;
            atomic::temp_written_hook();
            // Повторная сверка перед заменой: окно, в котором внешняя правка
            // могла бы потеряться, — только сама замена.
            if self.disk_hash_and_size(&abs)? != (disk_version.hash.clone(), disk_version.size) {
                continue;
            }
            let hash = blake3::hash(&bytes).to_hex().to_string();
            self.own_writes.record(path, &hash, bytes.len() as u64);
            atomic::replace(temp, &abs).map_err(io_error)?;
            let version = self.version_after_write(&abs, hash, bytes.len() as u64)?;
            return Ok(respond(version, copy_path));
        }
        Err(CoreError::new(ErrorCode::IoFailed))
    }

    /// Записывает заметку, которую пользователь мог и не открывать, по плану
    /// обновления ссылок (задача 0.2-4.5; С2-5.4, шаг 4): прочитать файл,
    /// построить новый текст `build` из **свежего** текста, записать
    /// атомарно с проверкой версии.
    ///
    /// - `build` получает файл целиком, как на диске (BOM как `U+FEFF` в
    ///   начале, переносы как есть), и возвращает новый текст или `None` —
    ///   менять нечего (файл не трогается, [`Rebuilt::Unchanged`]).
    /// - Больше `max_bytes` (настройка «максимальный размер для
    ///   редактирования») — `too_large`; не UTF-8 — `not_utf8`; файл только
    ///   для чтения, занят другой программой, нет прав — `busy`; прочие сбои
    ///   ввода-вывода и пути вне контура — `io`. Файла нет —
    ///   [`Rebuilt::Gone`]: его удалили или переместили, переписывать нечего.
    /// - Файл изменили снаружи между чтением и заменой — текст строится
    ///   заново из свежего, до [`WRITE_ATTEMPTS`] попыток; после этого —
    ///   `busy`. Чужая правка не затирается (инвариант 4), копия конфликта не
    ///   нужна: новый текст всегда построен из того, что на диске.
    /// - `before_replace(хэш прочитанного, хэш нового содержимого)`
    ///   вызывается перед заменой (после записи временного файла, до
    ///   повторной сверки с диском) — отметка в журнале обновления ссылок;
    ///   ошибка — `io`, файл не заменяется.
    /// - Своя запись — в журнал своих записей до замены (наблюдатель не
    ///   примет её за внешнюю); дата создания сохраняется, как у
    ///   [`Self::write_note`].
    pub fn write_note_rebuilt(
        &self,
        path: &VaultPath,
        max_bytes: u64,
        build: &dyn Fn(&str) -> Option<String>,
        before_replace: &mut dyn FnMut(&str, &str) -> CoreResult<()>,
    ) -> Result<Rebuilt, RelinkFailureReason> {
        let io = |_| RelinkFailureReason::Io;
        let abs = self.contour.resolve(path).map_err(io)?;
        require_note_name(path).map_err(io)?;
        let max_bytes = max_bytes.min(crate::commands::limits::MAX_NOTE_BYTES);
        for _ in 0..WRITE_ATTEMPTS {
            let meta = match std::fs::metadata(&abs) {
                Ok(meta) => meta,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Rebuilt::Gone),
                Err(e) => return Err(rebuild_failure(&e)),
            };
            if meta.is_dir() {
                return Ok(Rebuilt::Gone);
            }
            if meta.len() > max_bytes {
                return Err(RelinkFailureReason::TooLarge);
            }
            if meta.permissions().readonly() {
                return Err(RelinkFailureReason::Busy);
            }
            let (disk, disk_hash) =
                relink_phase!("file.read", self.read_for_rebuild(&abs, max_bytes))?;
            let Ok(text) = std::str::from_utf8(&disk) else {
                return Err(RelinkFailureReason::NotUtf8);
            };
            let Some(new_text) = relink_phase!("file.rewrite", build(text)) else {
                return Ok(Rebuilt::Unchanged);
            };
            let bytes = new_text.into_bytes();
            let temp =
                relink_phase!("file.temp", self.temp(atomic::Kind::Note, &bytes)).map_err(io)?;
            atomic::temp_written_hook();
            let hash = blake3::hash(&bytes).to_hex().to_string();
            relink_phase!("file.journal", before_replace(&disk_hash, &hash)).map_err(io)?;
            // Повторная сверка перед заменой: внешняя правка — строим заново.
            if relink_phase!("file.recheck", self.disk_hash_and_size(&abs)).map_err(io)?
                != (disk_hash, disk.len() as u64)
            {
                continue;
            }
            self.own_writes.record(path, &hash, bytes.len() as u64);
            relink_phase!("file.replace", atomic::replace(temp, &abs))
                .map_err(|e| rebuild_failure(&e))?;
            replaced_hook();
            // Файл уже заменён: заметка записана, даже если версию с диска
            // прочитать не удалось (дата изменения тогда неизвестна).
            let size = bytes.len() as u64;
            let version = relink_phase!(
                "file.version_after",
                self.version_after_write(&abs, hash.clone(), size)
            )
            .unwrap_or(FileVersion {
                hash,
                size,
                modified_ms: 0,
            });
            return Ok(Rebuilt::Written(version));
        }
        Err(RelinkFailureReason::Busy)
    }

    /// Байты заметки и их хэш для [`Self::write_note_rebuilt`]: итоговый
    /// путь проверен по дескриптору, больше `max_bytes` не читается.
    fn read_for_rebuild(
        &self,
        abs: &Path,
        max_bytes: u64,
    ) -> Result<(Vec<u8>, String), RelinkFailureReason> {
        let file = File::open(abs).map_err(|e| rebuild_failure(&e))?;
        self.contour
            .check_opened(&file, abs, false)
            .map_err(|_| RelinkFailureReason::Io)?;
        let mut bytes = Vec::new();
        file.take(max_bytes.saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|e| rebuild_failure(&e))?;
        if bytes.len() as u64 > max_bytes {
            return Err(RelinkFailureReason::TooLarge);
        }
        let hash = blake3::hash(&bytes).to_hex().to_string();
        Ok((bytes, hash))
    }

    /// Хэш и размер файла на диске сейчас.
    fn disk_hash_and_size(&self, abs: &Path) -> CoreResult<(String, u64)> {
        let mut file = File::open(abs).map_err(io_error)?;
        self.contour.check_opened(&file, abs, false)?;
        let mut hasher = blake3::Hasher::new();
        let size = std::io::copy(&mut file, &mut hasher).map_err(io_error)?;
        Ok((hasher.finalize().to_hex().to_string(), size))
    }

    /// Версия только что записанного файла: хэш и размер известны, дата —
    /// с диска (дескриптор проверен по контуру).
    fn version_after_write(&self, abs: &Path, hash: String, size: u64) -> CoreResult<FileVersion> {
        let file = File::open(abs).map_err(io_error)?;
        self.contour.check_opened(&file, abs, false)?;
        let meta = file.metadata().map_err(io_error)?;
        Ok(FileVersion {
            hash,
            size,
            modified_ms: meta.modified().map(millis).unwrap_or(0),
        })
    }

    /// Копия версии с диска рядом с заметкой: «Имя (внешняя версия
    /// ГГГГ-ММ-ДД ЧЧ-ММ).md» по местному времени изменения файла; имя занято
    /// (повтор в ту же минуту) — с номером: «… ЧЧ-ММ) 2.md». Файл появляется
    /// без затирания существующих (`persist_noclobber`).
    fn save_conflict_copy(
        &self,
        path: &VaultPath,
        abs: &Path,
        disk: &[u8],
        disk_version: &FileVersion,
    ) -> CoreResult<VaultPath> {
        let name = path.file_name().ok_or_else(contour::invalid_path)?;
        let (stem, extension) = name.rsplit_once('.').unwrap_or((name, ""));
        let modified = std::time::UNIX_EPOCH
            + std::time::Duration::from_millis(disk_version.modified_ms.max(0) as u64);
        let stamp = local_time::minute_stamp(modified);
        let dir = abs.parent().ok_or_else(contour::invalid_path)?;
        let parent: Vec<String> = path.components()[..path.components().len() - 1].to_vec();
        let hash = blake3::hash(disk).to_hex().to_string();
        for attempt in 1..=1000u32 {
            let suffix = if attempt == 1 {
                format!(" (внешняя версия {stamp})")
            } else {
                format!(" (внешняя версия {stamp}) {attempt}")
            };
            let copy_name = fit_name(stem, &suffix, extension);
            if self.sibling_taken(dir, &copy_name, None)? {
                continue;
            }
            let copy_path =
                VaultPath::from_components(parent.iter().cloned().chain([copy_name.clone()]));
            let temp = self.temp(atomic::Kind::Note, disk)?;
            self.own_writes.record(&copy_path, &hash, disk.len() as u64);
            match atomic::create_new(temp, &dir.join(&copy_name), Some(abs)) {
                Ok(()) => return Ok(copy_path),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(io_error(e)),
            }
        }
        Err(CoreError::new(ErrorCode::IoFailed))
    }

    /// Есть ли в папке `dir` элемент с тем же ключом имени, что `name`
    /// (кроме переименовываемого элемента `except`). `except` ищется сначала
    /// по точному написанию, а если так никто не называется — по ключу
    /// имени: интерфейс может прислать путь в другом регистре, чем на диске
    /// (Windows), и элемент не должен совпасть сам с собой.
    fn sibling_taken(&self, dir: &Path, name: &str, except: Option<&str>) -> CoreResult<bool> {
        let key = crate::names::key(name);
        let mut names = Vec::new();
        for entry in std::fs::read_dir(dir).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            if let Some(existing) = entry.file_name().to_str() {
                names.push(existing.to_owned());
            }
        }
        let except_exact = except.is_some_and(|e| names.iter().any(|n| n == e));
        let except_key = except.map(crate::names::key);
        Ok(names.iter().any(|existing| {
            let is_except = match except {
                Some(e) if except_exact => existing == e,
                Some(_) => except_key.as_ref() == Some(&crate::names::key(existing)),
                None => false,
            };
            !is_except && crate::names::key(existing) == key
        }))
    }

    /// Создаёт пустую заметку `name` (полное имя с `.md`; UTF-8 без BOM,
    /// переносы LF — пустой файл) в папке `dir`. Правила имён проверяются
    /// и здесь (защита в глубину, повторное ревью 0.4.1, п. 2).
    pub fn create_note(&self, dir: &VaultPath, name: &str) -> CoreResult<VaultPath> {
        check_name(name)?;
        if !crate::names::is_note(name) {
            return Err(CoreError::invalid_name(NameProblem::NoteExtension));
        }
        let (dir_abs, path) = self.prepare_new_entry(dir, name)?;
        let empty = blake3::hash(b"").to_hex().to_string();
        self.own_writes.record(&path, &empty, 0);
        File::create_new(dir_abs.join(name)).map_err(io_error)?;
        Ok(path)
    }

    /// Создаёт папку `name` в папке `dir`.
    pub fn create_folder(&self, dir: &VaultPath, name: &str) -> CoreResult<VaultPath> {
        check_name(name)?;
        let (dir_abs, path) = self.prepare_new_entry(dir, name)?;
        std::fs::create_dir(dir_abs.join(name)).map_err(io_error)?;
        Ok(path)
    }

    /// Папка существует, проверена по дескриптору, имени `name` в ней нет
    /// (по ключу имени). Возвращает путь папки на диске и путь нового
    /// элемента.
    fn prepare_new_entry(&self, dir: &VaultPath, name: &str) -> CoreResult<(PathBuf, VaultPath)> {
        let path = child(dir, name);
        self.contour.resolve(&path)?;
        let dir_abs = self.existing_dir(dir)?;
        if self.sibling_taken(&dir_abs, name, None)? {
            return Err(CoreError::new(ErrorCode::AlreadyExists));
        }
        Ok((dir_abs, path))
    }

    /// Существующая папка хранилища (не файл), итоговый путь проверен по
    /// дескриптору. Нет или это файл — `not_found`.
    fn existing_dir(&self, dir: &VaultPath) -> CoreResult<PathBuf> {
        let abs = self.contour.resolve(dir)?;
        let meta = std::fs::symlink_metadata(&abs).map_err(io_error)?;
        if !meta.is_dir() {
            return Err(CoreError::new(ErrorCode::NotFound));
        }
        let handle = contour::open_dir(&abs).map_err(io_error)?;
        self.contour.check_opened(&handle, &abs, false)?;
        Ok(abs)
    }

    /// Существующий элемент хранилища (не корень), итоговый путь проверен
    /// по дескриптору (у папки — дескриптор папки).
    fn existing_entry(&self, path: &VaultPath) -> CoreResult<(PathBuf, std::fs::Metadata)> {
        require_not_root(path)?;
        let abs = self.contour.resolve(path)?;
        let meta = std::fs::symlink_metadata(&abs).map_err(io_error)?;
        let handle = if meta.is_dir() {
            contour::open_dir(&abs)
        } else {
            File::open(&abs)
        }
        .map_err(io_error)?;
        self.contour.check_opened(&handle, &abs, false)?;
        Ok((abs, meta))
    }

    /// Совпадение имени с соседями в папке `dir` по ключу имени
    /// (`names::key`); правила самого имени проверяются и здесь.
    /// `renaming` — переименовываемый элемент: он не совпадение сам с собой,
    /// поэтому смена только регистра разрешена.
    pub fn check_new_name(
        &self,
        dir: &VaultPath,
        name: &str,
        renaming: Option<&VaultPath>,
    ) -> CoreResult<NameCheck> {
        let dir_abs = self.existing_dir(dir)?;
        if let Some(problem) = entry_name_problem(name) {
            return Ok(NameCheck::rejected(problem));
        }
        let except = renaming
            .filter(|r| r.components().len() == dir.components().len() + 1)
            .filter(|r| same_keys(&r.components()[..dir.components().len()], dir.components()))
            .and_then(VaultPath::file_name);
        if self.sibling_taken(&dir_abs, name, except)? {
            return Ok(NameCheck::rejected(NameProblem::Duplicate));
        }
        Ok(NameCheck::Ok { warning: None })
    }

    /// Переименовывает файл или папку; возвращает новый путь. Существующий
    /// элемент не затирается (`already_exists`). Смена только регистра
    /// разрешена; на Windows — через промежуточное скрытое имя в той же
    /// папке.
    pub fn rename(&self, path: &VaultPath, new_name: &str) -> CoreResult<VaultPath> {
        let (abs, _) = self.existing_entry(path)?;
        check_name(new_name)?;
        let old_name = path.file_name().ok_or_else(contour::invalid_path)?;
        if let Some(problem) = crate::names::check_rename_keeps_kind(old_name, new_name) {
            return Err(CoreError::invalid_name(problem));
        }
        let new_path = child(
            &VaultPath::from_components(
                path.components()[..path.components().len() - 1]
                    .iter()
                    .cloned(),
            ),
            new_name,
        );
        self.contour.resolve(&new_path)?;
        if new_name == old_name {
            return Ok(path.clone());
        }
        let parent = abs.parent().ok_or_else(contour::invalid_path)?;
        if self.sibling_taken(parent, new_name, Some(old_name))? {
            return Err(CoreError::new(ErrorCode::AlreadyExists));
        }
        let target = parent.join(new_name);
        let case_only = crate::names::key(old_name) == crate::names::key(new_name);
        // Журнал своих переименований — до действия: событие наблюдателя
        // может прийти раньше ответа команды (задача 0.2-4.2).
        self.own_writes.record_rename(path, &new_path);
        let done = if case_only {
            // NTFS умеет сменить регистр одним переименованием; двухшаговый
            // путь через скрытое имя — запасной (другие ФС, сетевые папки).
            let crash = fsops::take_crash_after_first_step();
            if crash || fsops::rename_noreplace(&abs, &target).is_err() {
                self.rename_in_two_steps(path, &new_path, &abs, &target, crash)
            } else {
                Ok(())
            }
        } else {
            fsops::rename_noreplace(&abs, &target).map_err(io_error)
        };
        if let Err(error) = done {
            self.own_writes.forget_rename(path, &new_path);
            return Err(error);
        }
        disk_renamed_hook();
        Ok(new_path)
    }

    /// Смена только регистра в два шага: `имя` → `.rhizomind-rename-…` →
    /// `Имя`. Перед первым шагом пишется журнал `.rhizomind/rename.json`:
    /// прерванное переименование доводит до конца следующее открытие.
    fn rename_in_two_steps(
        &self,
        path: &VaultPath,
        new_path: &VaultPath,
        abs: &Path,
        target: &Path,
        crash_after_first_step: bool,
    ) -> CoreResult<()> {
        let hash = blake3::hash(new_path.components().join("/").as_bytes()).to_hex();
        let step_name = format!(".rhizomind-rename-{}", &hash.as_str()[..16]);
        let parent: Vec<String> = path.components()[..path.components().len() - 1].to_vec();
        let step = VaultPath::from_components(parent.into_iter().chain([step_name]));
        let step_abs = self.contour.resolve(&step)?;
        let journal = fsops::RenameJournal {
            from: path.clone(),
            step: step.clone(),
            to: new_path.clone(),
        };
        let bytes =
            serde_json::to_vec(&journal).map_err(|_| CoreError::new(ErrorCode::IoFailed))?;
        self.write_service_file(RENAME_JOURNAL, &bytes)?;
        let journal_path = self.service.join(RENAME_JOURNAL);
        if let Err(error) = fsops::rename_noreplace(abs, &step_abs) {
            let _ = std::fs::remove_file(&journal_path);
            return Err(io_error(error));
        }
        if crash_after_first_step {
            return Err(CoreError::new(ErrorCode::IoFailed));
        }
        let second = fsops::rename_noreplace(&step_abs, target);
        if second.is_err() {
            let _ = fsops::rename_noreplace(&step_abs, abs);
        }
        let _ = std::fs::remove_file(&journal_path);
        second.map_err(io_error)
    }

    /// Перемещает файл или папку в `new_dir`; возвращает новый путь.
    /// Существующий элемент не затирается; папку нельзя переместить в себя
    /// или в свою вложенную папку (`invalid_path`).
    pub fn move_entry(&self, path: &VaultPath, new_dir: &VaultPath) -> CoreResult<VaultPath> {
        // Сначала контур обоих путей, потом их наличие на диске.
        require_not_root(path)?;
        self.contour.resolve(path)?;
        self.contour.resolve(new_dir)?;
        let (abs, _) = self.existing_entry(path)?;
        let dir_abs = self.existing_dir(new_dir)?;
        let n = path.components().len();
        if new_dir.components().len() >= n
            && same_keys(&new_dir.components()[..n], path.components())
        {
            return Err(contour::invalid_path());
        }
        let name = path.file_name().ok_or_else(contour::invalid_path)?;
        if new_dir.components().len() == n - 1
            && same_keys(new_dir.components(), &path.components()[..n - 1])
        {
            return Ok(path.clone());
        }
        if self.sibling_taken(&dir_abs, name, None)? {
            return Err(CoreError::new(ErrorCode::AlreadyExists));
        }
        let new_path = child(new_dir, name);
        // Журнал своих переносов — до действия (задача 0.2-4.2).
        self.own_writes.record_rename(path, &new_path);
        if let Err(error) = fsops::rename_noreplace(&abs, &dir_abs.join(name)) {
            self.own_writes.forget_rename(path, &new_path);
            return Err(io_error(error));
        }
        disk_renamed_hook();
        Ok(new_path)
    }

    /// Удаляет в корзину ОС (в отдельном потоке). На томе без корзины
    /// спрашивает `confirm_permanent` (окно подтверждения ядра, задача 1.7)
    /// и удаляет безвозвратно только при согласии — после повторной
    /// проверки пути по контуру (между вопросом и удалением могло пройти
    /// время).
    pub fn trash(
        &self,
        path: &VaultPath,
        confirm_permanent: &dyn Fn(&VaultPath) -> bool,
    ) -> CoreResult<TrashOutcome> {
        let (abs, _) = self.existing_entry(path)?;
        let result = match self.trash_backend.as_ref() {
            Some(backend) => backend(&abs),
            None => fsops::os_trash(&abs),
        };
        match result {
            Ok(()) => Ok(TrashOutcome::Trashed),
            // Корзина есть, но не приняла (файл занят, нет прав):
            // безвозвратное удаление не предлагается.
            Err(TrashFailure::Failed) => Err(CoreError::new(ErrorCode::IoFailed)),
            Err(TrashFailure::NoTrash) => {
                if !confirm_permanent(path) {
                    return Ok(TrashOutcome::Cancelled);
                }
                let (abs, meta) = self.existing_entry(path)?;
                if meta.is_dir() {
                    std::fs::remove_dir_all(&abs)
                } else {
                    std::fs::remove_file(&abs)
                }
                .map_err(io_error)?;
                Ok(TrashOutcome::DeletedPermanently)
            }
        }
    }

    /// Настройки хранилища из `.rhizomind/settings.json`
    /// ([`SettingsFile::to_settings`]); файла нет или он не читается как
    /// JSON — значения по умолчанию.
    pub fn read_settings(&self) -> CoreResult<Settings> {
        Ok(self.read_settings_file()?.to_settings())
    }

    fn read_settings_file(&self) -> CoreResult<SettingsFile> {
        Ok(self.read_settings_state()?.0)
    }

    /// Настройки с диска и признак «файл есть, но испорчен» (не JSON-объект
    /// или больше 4 МБ).
    fn read_settings_state(&self) -> CoreResult<(SettingsFile, bool)> {
        Ok(match self.read_service_file(SETTINGS_FILE)? {
            ServiceRead::Missing => (SettingsFile::default(), false),
            ServiceRead::TooLarge => (SettingsFile::default(), true),
            ServiceRead::Bytes(bytes) => match SettingsFile::parse(&bytes) {
                Some(file) => (file, false),
                None => (SettingsFile::default(), true),
            },
        })
    }

    /// Служебная папка `.rhizomind/` — настоящая папка внутри корня (её
    /// могли подменить ссылкой после открытия хранилища).
    fn check_service_dir(&self) -> CoreResult<()> {
        let meta = std::fs::symlink_metadata(&self.service).map_err(io_error)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(contour::outside_vault());
        }
        let handle = contour::open_dir(&self.service).map_err(io_error)?;
        self.contour.check_opened(&handle, &self.service, true)
    }

    /// Служебный файл `.rhizomind/<name>` с общим пределом 4 МБ.
    fn read_service_file(&self, name: &str) -> CoreResult<ServiceRead> {
        self.read_service_file_limited(name, MAX_SERVICE_FILE_BYTES)
    }

    /// Служебный файл `.rhizomind/<name>` с собственным пределом `limit`
    /// (файл индекса — 256 МБ, задача 0.2-1.3; остальные служебные файлы —
    /// через [`Self::read_service_file`] с общими 4 МБ). Служебная папка и
    /// итоговый путь файла проверены по дескриптору; файл больше предела не
    /// читается (`TooLarge`, по размеру до чтения и по прочитанному).
    pub(crate) fn read_service_file_limited(
        &self,
        name: &str,
        limit: u64,
    ) -> CoreResult<ServiceRead> {
        self.check_service_dir()?;
        let path = self.service.join(name);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => return Err(contour::outside_vault()),
            Ok(meta) if !meta.is_file() || meta.len() > limit => {
                return Ok(ServiceRead::TooLarge);
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(ServiceRead::Missing),
            Err(e) => return Err(io_error(e)),
        }
        let file = File::open(&path).map_err(io_error)?;
        self.contour.check_opened_in(&file, &path, &self.service)?;
        let mut bytes = Vec::new();
        file.take(limit.saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        Ok(if bytes.len() as u64 <= limit {
            ServiceRead::Bytes(bytes)
        } else {
            ServiceRead::TooLarge
        })
    }

    /// Существующая видимая папка, выбранная в настройках открытого хранилища.
    fn check_selected_folder(&self, path: &VaultPath) -> CoreResult<()> {
        path.check()?;
        if path.components().iter().any(|part| part.starts_with('.')) {
            return Err(contour::invalid_path());
        }
        #[cfg(any(windows, target_os = "linux"))]
        {
            let relative: std::path::PathBuf = path.components().iter().collect();
            anchored::Root::open(self.root())?.dir(&relative)?;
            Ok(())
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        self.existing_dir(path).map(|_| ())
    }

    /// Записывает настройки хранилища атомарно ([`SettingsFile::update`]).
    /// Испорченный файл (не разобрался, больше 4 МБ) не затирается молча:
    /// сначала копия `settings.json.bak` (`.bak.2`, … — без затирания
    /// прежних копий).
    pub fn write_settings(&self, settings: &Settings) -> CoreResult<()> {
        let (mut file, broken) = self.read_settings_state()?;
        let current = file.to_settings();
        if let Some(folder) = &settings.template_folder
            && current.template_folder.as_ref() != Some(folder)
        {
            self.check_selected_folder(folder)?;
        }
        for (ext, folder) in &settings.attachment_folders {
            if current.attachment_folders.get(ext) != Some(folder) {
                self.check_selected_folder(folder)?;
            }
        }
        file.update(settings);
        let bytes =
            serde_json::to_vec_pretty(&file).map_err(|_| CoreError::new(ErrorCode::IoFailed))?;
        if bytes.len() as u64 > MAX_SERVICE_FILE_BYTES {
            return Err(CoreError::invalid_argument("settings"));
        }
        if broken {
            self.backup_service_file(SETTINGS_FILE)?;
        }
        self.write_service_file(SETTINGS_FILE, &bytes)
    }

    /// Копия служебного файла `<name>.bak` (или `.bak.N`) рядом с ним.
    fn backup_service_file(&self, name: &str) -> CoreResult<()> {
        let source = self.service.join(name);
        let mut input = File::open(&source).map_err(io_error)?;
        self.contour
            .check_opened_in(&input, &source, &self.service)?;
        for attempt in 1..=1000u32 {
            let backup = if attempt == 1 {
                format!("{name}.bak")
            } else {
                format!("{name}.bak.{attempt}")
            };
            let target = self.service.join(backup);
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
            {
                Ok(mut output) => {
                    self.contour
                        .check_opened_in(&output, &target, &self.service)?;
                    std::io::copy(&mut input, &mut output).map_err(io_error)?;
                    output.sync_all().map_err(io_error)?;
                    return Ok(());
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(io_error(e)),
            }
        }
        Err(CoreError::new(ErrorCode::IoFailed))
    }

    /// Раскладка окна из `.rhizomind/workspace.json`; файла нет — `None`.
    /// Не JSON-объект — как будто раскладки нет. Модель раскладки v1 и её
    /// версия — внутри объекта (ADR 0003, интерфейс); ядро хранит как есть.
    pub fn read_workspace(&self) -> CoreResult<Option<Workspace>> {
        Ok(self
            .read_service_file(WORKSPACE_FILE)?
            .bytes()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .and_then(|value| match value {
                serde_json::Value::Object(map) => Some(Workspace(map)),
                _ => None,
            }))
    }

    /// Записывает раскладку окна атомарно.
    pub fn write_workspace(&self, workspace: &Workspace) -> CoreResult<()> {
        let bytes = serde_json::to_vec_pretty(workspace)
            .map_err(|_| CoreError::new(ErrorCode::IoFailed))?;
        self.write_service_file(WORKSPACE_FILE, &bytes)
    }

    /// Атомарно пишет служебный файл `.rhizomind/<name>`. Служебная папка
    /// проверена по дескриптору, временный файл — тоже (до записи байтов);
    /// файл-ссылка не заменяется (`outside_vault`).
    pub(crate) fn write_service_file(&self, name: &str, bytes: &[u8]) -> CoreResult<()> {
        self.check_service_dir()?;
        let path = self.service.join(name);
        let exists = match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
                return Err(contour::outside_vault());
            }
            Ok(_) => true,
            Err(_) => false,
        };
        let temp = self.temp(atomic::Kind::Service, bytes)?;
        if exists {
            return atomic::replace(temp, &path).map_err(io_error);
        }
        match atomic::create_new(temp, &path, None) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let temp = self.temp(atomic::Kind::Service, bytes)?;
                atomic::replace(temp, &path).map_err(io_error)
            }
            other => other.map_err(io_error),
        }
    }

    /// Удаляет служебный файл `file` из `.rhizomind/`. Служебная папка
    /// проверена по дескриптору; ссылка или не файл не удаляются
    /// (`outside_vault`); файла нет — не ошибка.
    pub(crate) fn remove_service_file(&self, file: ServiceFile) -> CoreResult<()> {
        self.check_service_dir()?;
        let path = self.service.join(file.name());
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
                Err(contour::outside_vault())
            }
            Ok(_) => match std::fs::remove_file(&path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(io_error(e)),
                _ => Ok(()),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(io_error(e)),
        }
    }

    /// SQLite не получает путь к файлам. Сохранение готового образа и удаление
    /// старого производного файла выполняются в закреплённом служебном каталоге.
    pub(crate) fn publish_search_index(&self, bytes: &[u8]) -> CoreResult<()> {
        #[cfg(any(windows, target_os = "linux"))]
        return self.publish_search_index_with(bytes, || {});
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            let _ = bytes;
            Err(CoreError::new(ErrorCode::IoFailed))
        }
    }

    #[cfg(any(windows, target_os = "linux"))]
    pub(crate) fn publish_search_index_with(
        &self,
        bytes: &[u8],
        after_open: impl FnOnce(),
    ) -> CoreResult<()> {
        let root = anchored::Root::open(self.root())?;
        let service = root.dir(Path::new(SERVICE_DIR))?;
        let staging = root.dir(&Path::new(SERVICE_DIR).join(TMP_DIR))?;
        after_open();
        contour::check_opened_at(&service.file, &self.service)?;
        contour::check_opened_at(&staging.file, &self.tmp_dir())?;
        for name in [
            crate::index::store::FILE_NAME,
            ServiceFile::LegacyIndex.name(),
        ] {
            match std::fs::symlink_metadata(service.path_for_io().join(name)) {
                Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() => {
                    return Err(contour::outside_vault());
                }
                Ok(_) => (),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => return Err(io_error(error)),
            }
        }
        root.publish_index(&service, &staging, bytes)
    }

    /// Открывает существующий служебный файл `file` в `.rhizomind/` для
    /// дописывания в конец (отметки журнала обновления ссылок). Имя
    /// фиксированное ([`ServiceFile`]); служебная папка проверена по
    /// дескриптору; файл-ссылка или не файл — `outside_vault` (на Unix ещё и
    /// `O_NOFOLLOW`); **до** первой записи по дескриптору проверены итоговый
    /// путь и то, что у файла одно имя (жёсткая ссылка — `outside_vault`). Файла
    /// нет — `not_found` (он создаётся атомарно [`Self::write_service_file`]).
    pub(crate) fn open_service_append(&self, file: ServiceFile) -> CoreResult<ServiceAppend> {
        self.check_service_dir()?;
        let path = self.service.join(file.name());
        let meta = std::fs::symlink_metadata(&path).map_err(io_error)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(contour::outside_vault());
        }
        let mut options = std::fs::OpenOptions::new();
        options.append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        let handle = options.open(&path).map_err(io_error)?;
        self.contour
            .check_opened_in(&handle, &path, &self.service)?;
        // Жёсткая ссылка: тот же файл может иметь имя и вне хранилища.
        if !single_name(&handle) {
            return Err(contour::outside_vault());
        }
        Ok(ServiceAppend(handle))
    }
}

/// Служебные файлы с фиксированным именем, которые ядро удаляет или
/// дописывает (не через атомарную замену).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceFile {
    /// Журнал обновления ссылок `link-update.json` (задача 0.2-4.5).
    LinkUpdate,
    /// Производный индекс связей выпуска 0.2.
    LegacyIndex,
}

impl ServiceFile {
    /// Имя файла в `.rhizomind/`.
    pub fn name(self) -> &'static str {
        match self {
            ServiceFile::LinkUpdate => "link-update.json",
            ServiceFile::LegacyIndex => "index.json",
        }
    }
}

/// Служебный файл, открытый для дописывания ([`Vault::open_service_append`]);
/// дескриптор проверен по контуру.
#[derive(Debug)]
pub struct ServiceAppend(File);

impl ServiceAppend {
    /// Дописывает `bytes` в конец; `sync` — сбросить на диск до возврата.
    pub fn append(&mut self, bytes: &[u8], sync: bool) -> CoreResult<()> {
        use std::io::Write;
        self.0.write_all(bytes).map_err(io_error)?;
        if sync {
            self.0.sync_data().map_err(io_error)?;
        }
        Ok(())
    }
}

/// Итог [`Vault::write_note_rebuilt`], когда пропуска нет.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rebuilt {
    /// Записана новая версия.
    Written(FileVersion),
    /// Менять нечего — файл не тронут.
    Unchanged,
    /// Заметки больше нет (удалили или переместили) — переписывать нечего.
    Gone,
}

/// Результат чтения служебного файла.
#[derive(Debug)]
pub enum ServiceRead {
    /// Файла нет.
    Missing,
    /// Файл больше предела (общий — 4 МБ) или не обычный файл — не читается.
    TooLarge,
    /// Содержимое.
    Bytes(Vec<u8>),
}

impl ServiceRead {
    /// Содержимое, если прочитано.
    fn bytes(self) -> Option<Vec<u8>> {
        match self {
            ServiceRead::Bytes(bytes) => Some(bytes),
            _ => None,
        }
    }
}

/// Путь `dir/name`.
fn child(dir: &VaultPath, name: &str) -> VaultPath {
    VaultPath::from_components(dir.components().iter().cloned().chain([name.to_owned()]))
}

/// Имя `stem + suffix + .extension`, укороченное по основе до предела NTFS
/// (255 единиц UTF-16); точка и пробел в конце основы убираются.
fn fit_name(stem: &str, suffix: &str, extension: &str) -> String {
    let tail = if extension.is_empty() {
        suffix.to_owned()
    } else {
        format!("{suffix}.{extension}")
    };
    let budget =
        crate::commands::limits::MAX_COMPONENT_UTF16.saturating_sub(tail.encode_utf16().count());
    let mut base = String::new();
    let mut used = 0;
    for c in stem.chars() {
        if used + c.len_utf16() > budget {
            break;
        }
        used += c.len_utf16();
        base.push(c);
    }
    format!("{}{tail}", base.trim_end_matches(['.', ' ']))
}

/// Правила имён для нового имени — те же причины, что у команды
/// `name_check` ([`entry_name_problem`]), затем правила контура
/// (`invalid_path`, защита в глубину).
fn check_name(name: &str) -> CoreResult<()> {
    if let Some(problem) = entry_name_problem(name) {
        return Err(CoreError::invalid_name(problem));
    }
    check_component(name)
}

/// Причина, по которой имя нового элемента не подходит: правила имён
/// Windows (`names::check`) и имя служебной папки `.rhizomind` в любом
/// регистре — `reserved_name` (имя занято приложением). Одна функция для
/// проверки при вводе (`name_check`, [`Vault::check_new_name`]) и для
/// создания и переименования: причины совпадают (ревью 1.2, задача 1.7).
pub fn entry_name_problem(name: &str) -> Option<NameProblem> {
    crate::names::check(name).or_else(|| is_service_dir(name).then_some(NameProblem::ReservedName))
}

/// Пути совпадают по ключам имён компонентов.
fn same_keys(a: &[String], b: &[String]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(x, y)| crate::names::key(x) == crate::names::key(y))
}

/// Ответ записи: с копией конфликта или без.
fn respond(version: FileVersion, copy_path: Option<VaultPath>) -> NoteWriteResponse {
    match copy_path {
        Some(copy_path) => NoteWriteResponse::ConflictSaved { version, copy_path },
        None => NoteWriteResponse::Saved { version },
    }
}

/// Операция не над корнем хранилища.
fn require_not_root(path: &VaultPath) -> CoreResult<()> {
    if path.components().is_empty() {
        Err(contour::invalid_path())
    } else {
        Ok(())
    }
}

/// Имя пути — имя заметки (`.md`).
fn require_note_name(path: &VaultPath) -> CoreResult<()> {
    if path.file_name().is_some_and(crate::names::is_note) {
        Ok(())
    } else {
        Err(CoreError::new(ErrorCode::NotANote))
    }
}

/// Версия файла по содержимому и метаданным того же дескриптора.
fn version_of(bytes: &[u8], meta: &std::fs::Metadata) -> FileVersion {
    FileVersion {
        hash: blake3::hash(bytes).to_hex().to_string(),
        size: bytes.len() as u64,
        modified_ms: meta.modified().map(millis).unwrap_or(0),
    }
}

/// Время файловой системы → миллисекунды UTC.
fn millis(time: std::time::SystemTime) -> i64 {
    match time.duration_since(std::time::UNIX_EPOCH) {
        Ok(after) => after.as_millis() as i64,
        Err(before) => -(before.duration().as_millis() as i64),
    }
}

/// Ошибка ОС → ошибка ядра без подробностей (в ошибках для интерфейса нет
/// путей и текста ОС, инварианты 2, 3).
fn io_error(error: std::io::Error) -> CoreError {
    use std::io::ErrorKind;
    if atomic::is_outside(&error) {
        return contour::outside_vault();
    }
    CoreError::new(match error.kind() {
        ErrorKind::NotFound | ErrorKind::NotADirectory => ErrorCode::NotFound,
        ErrorKind::AlreadyExists | ErrorKind::DirectoryNotEmpty => ErrorCode::AlreadyExists,
        _ => ErrorCode::IoFailed,
    })
}

/// У открытого файла ровно одно имя (не жёсткая ссылка): Unix — `nlink`,
/// Windows — `nNumberOfLinks` из `GetFileInformationByHandle`.
fn single_name(file: &File) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        file.metadata().is_ok_and(|meta| meta.nlink() == 1)
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        // SAFETY: структура из простых чисел, нули — допустимое значение.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: дескриптор открыт и живёт дольше вызова; `info` — наш буфер.
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
        ok != 0 && info.nNumberOfLinks == 1
    }
}

/// Ошибка ОС при записи чужой заметки → причина пропуска (С2-3.5 «Где
/// ссылки не могут быть обновлены»): занят другой программой, только чтение,
/// нет прав — `busy` (можно повторить); остальное — `io`.
fn rebuild_failure(error: &std::io::Error) -> RelinkFailureReason {
    use std::io::ErrorKind;
    if matches!(
        error.kind(),
        ErrorKind::PermissionDenied
            | ErrorKind::ReadOnlyFilesystem
            | ErrorKind::ResourceBusy
            | ErrorKind::ExecutableFileBusy
    ) {
        return RelinkFailureReason::Busy;
    }
    // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION,
    // ERROR_UNABLE_TO_REMOVE_REPLACED (`ReplaceFileW` не смог убрать
    // заменяемый файл — он открыт без общего доступа).
    #[cfg(windows)]
    if matches!(error.raw_os_error(), Some(32 | 33 | 1175)) {
        return RelinkFailureReason::Busy;
    }
    RelinkFailureReason::Io
}

/// Один из компонентов пути — служебная папка `.rhizomind` (по ключу имени).
fn is_inside_service_dir(path: &Path) -> bool {
    path.components()
        .any(|c| is_service_dir(&c.as_os_str().to_string_lossy()))
}

fn unavailable() -> CoreError {
    CoreError::new(ErrorCode::VaultUnavailable)
}

#[cfg(test)]
thread_local! {
    static AFTER_DISK_RENAME: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Тестовый шов: `action` выполнится один раз в этом потоке сразу после
/// переименования или переноса на диске, до ответа команды — так тесты
/// задают порядок «событие наблюдателя раньше ответа» (задача 0.2-4.2).
#[cfg(test)]
pub(crate) fn after_disk_rename(action: impl FnOnce() + 'static) {
    AFTER_DISK_RENAME.with(|cell| *cell.borrow_mut() = Some(Box::new(action)));
}

#[cfg(test)]
thread_local! {
    static AFTER_REPLACED: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Тестовый шов: `action` выполнится один раз в этом потоке сразу после
/// замены файла в [`Vault::write_note_rebuilt`], до чтения версии.
#[cfg(test)]
pub(crate) fn after_replaced(action: impl FnOnce() + 'static) {
    AFTER_REPLACED.with(|cell| *cell.borrow_mut() = Some(Box::new(action)));
}

/// Точка шва [`after_replaced`]; вне тестов ничего не делает.
fn replaced_hook() {
    #[cfg(test)]
    if let Some(action) = AFTER_REPLACED.with(|cell| cell.borrow_mut().take()) {
        action();
    }
}

/// Точка шва [`after_disk_rename`]; вне тестов ничего не делает.
fn disk_renamed_hook() {
    #[cfg(test)]
    if let Some(action) = AFTER_DISK_RENAME.with(|cell| cell.borrow_mut().take()) {
        action();
    }
}

#[cfg(test)]
mod tests;
