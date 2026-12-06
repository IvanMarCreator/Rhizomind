//! Команды ядра API v1 — контракт между ядром и интерфейсом (спецификация
//! 0.1, С5.5; ADR 0009).
//!
//! Каждая команда:
//! - перечислена в [`list.rs`](list.rs) — оттуда строятся и
//!   `AppManifest::commands` в `build.rs`, и обработчик [`handler`];
//! - разрешена главному окну в `capabilities/main.json` (`allow-<команда>`);
//! - описана снимком `contracts/v1/<команда>.snap` (запрос, ответ, ошибки),
//!   который проверяют и `cargo test`, и Vitest (`src/api/`);
//! - принимает параметры одним объектом `request` со строгой схемой
//!   (`deny_unknown_fields`): интерфейс вызывает `invoke("note_read",
//!   { request: { path } })`;
//! - работает только с хранилищем своего окна ([`Core`]): хранилище
//!   выбирается по метке окна, из которого пришёл вызов, а не по параметру
//!   от интерфейса — окно не может обратиться к хранилищу другого окна;
//! - асинхронная, а обращения к диску и тяжёлые вычисления — в отдельном
//!   потоке ([`blocking`], `spawn_blocking`): окно не замирает, рабочие
//!   потоки async не заняты.
//!
//! Порядок проверки в каждой команде (задача 1.7): типы и лишние поля —
//! при разборе (`deny_unknown_fields`, отказ строкой Tauri до вызова);
//! пределы длины и числа элементов — [`limits`]; каждый компонент пути —
//! [`checked_path`] (`invalid_path`); правила имён для нового имени —
//! [`check_entry_name`] (`invalid_name` с причиной, та же, что у
//! `name_check`); затем модуль ядра, который ещё раз проверяет контур по
//! диску и по дескриптору.

mod attachment;
mod clipboard;
mod embed;
mod error;
mod events;
mod files;
pub mod hotkeys;
mod index_cmds;
pub mod limits;
mod links;
#[macro_use]
mod list;
mod note;
mod note_list;
mod relink_cmds;
mod settings;
mod types;
mod vaults;
mod window;

#[cfg(test)]
mod acl_tests;
#[cfg(test)]
mod contract_tests;
#[cfg(test)]
pub(crate) mod core_tests;
#[cfg(test)]
mod note_list_perf;

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, RwLock, RwLockReadGuard, RwLockWriteGuard};

pub use attachment::*;
pub use clipboard::*;
pub use embed::*;
pub use error::{CoreError, CoreResult, ErrorCode, NameProblem};
pub use events::{
    EVENT_NAMES, IndexChangedPayload, LinksFlushRequestedPayload, LinksPendingPayload,
    LinksProgressPayload, LinksUpdateReason, LinksUpdatedPayload, NoteChangedPayload,
    NoteConflictSavedPayload, NoteDeletedPayload, NoteRenamedPayload, PathRename, PendingReason,
    RelinkFailure, RelinkFailureReason, RelinkOutcome, TreeChange, VaultAvailabilityPayload,
    VaultChangedPayload, WindowCloseRequestedPayload, event,
};
pub use files::*;
pub use hotkeys::HotkeyOverrides;
pub use index_cmds::*;
pub use links::*;
pub use note::*;
pub use note_list::NoteList;
pub use relink_cmds::*;
pub use settings::*;
pub use types::{
    API_VERSION, CurrentVault, EntryKind, FileVersion, RelinkToken, VaultId, VaultPath,
    VaultSummary,
};
pub use vaults::*;
pub use window::*;

use crate::events::{Emit, VaultEvents};
use crate::own_writes::OwnWrites;
use crate::registry::Registry;
use crate::vault::{OpenOptions, TrashBackend, Vault};
use crate::watcher::VaultWatcher;

/// Имена всех команд ядра — тот же список, что в `AppManifest::commands`.
pub const COMMAND_NAMES: &[&str] = with_core_commands!(core_command_names);

/// Команды только окна «Управление хранилищами» (задача 2.8б): у окон
/// хранилищ прав на них нет (`capabilities/main.json`), а ядро отказывает
/// любому другому окну (`vaults::require_manager`).
pub const MANAGER_ONLY_COMMANDS: &[&str] = &[
    "vault_create",
    "vault_open_folder",
    "vault_remove_from_list",
    "folder_pick",
];

/// Все права окна «Управление хранилищами» (`capabilities/manager.json`):
/// команды только для него и общие — список, своё окно, открытие хранилища.
pub const MANAGER_COMMANDS: &[&str] = &[
    "vault_list",
    "vault_current",
    "vault_open",
    "vault_create",
    "vault_open_folder",
    "vault_remove_from_list",
    "folder_pick",
];

macro_rules! core_handler {
    ($($command:ident),* $(,)?) => {
        tauri::generate_handler![$($command),*]
    };
}

/// Обработчик всех команд ядра для `Builder::invoke_handler`.
pub fn handler<R: tauri::Runtime>() -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static
{
    with_core_commands!(core_handler)
}

/// Хранилище, открытое в окне, и вычисляемые по нему данные.
#[derive(Debug)]
pub struct OpenVault {
    /// Идентификатор в списке хранилищ.
    pub summary: VaultSummary,
    /// Файлы и контур.
    pub vault: Vault,
    /// Список заметок, разрешение ссылок и быстрый переход.
    notes: RwLock<NoteList>,
    /// Порядок подготовки и применения снимков с диска. Пока наблюдатель
    /// читает метаданные, ссылки и быстрый переход доступны для чтения.
    note_updates: Mutex<()>,
    /// Заметка, показанная в окне (`window_shown_note`, задача 2.12): по ней
    /// ядро ставит заголовок окна. Меняется под замком списка заметок
    /// (чтение — команда, запись — наблюдатель): порядок «команда ↔
    /// наблюдатель» один и тот же.
    shown: Mutex<Option<VaultPath>>,
    /// Индекс хранилища: обратные ссылки и теги (задача 0.2-1.4).
    pub index: WindowIndex,
    /// Обновление ссылок: знаки планов, запись ввода, очередь планов
    /// (задача 0.2-4.6).
    pub relink: Relinker,
}

impl OpenVault {
    /// Открытое хранилище со списком заметок с диска.
    pub fn new(summary: VaultSummary, vault: Vault) -> CoreResult<Self> {
        let notes = NoteList::new(vault.notes()?);
        let relink = Relinker::for_root(vault.root());
        Ok(Self {
            summary,
            vault,
            notes: RwLock::new(notes),
            note_updates: Mutex::new(()),
            shown: Mutex::new(None),
            index: WindowIndex::new(),
            relink,
        })
    }

    /// Список заметок для чтения (ссылки, быстрый переход).
    pub fn read_notes(&self) -> RwLockReadGuard<'_, NoteList> {
        self.notes
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Список заметок для изменения.
    pub fn write_notes(&self) -> RwLockWriteGuard<'_, NoteList> {
        self.notes
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Снимок с диска и запись в список составляют одно обновление относительно
    /// других писателей. Замок самого списка нужен лишь для применения.
    pub(crate) fn note_update_guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.note_updates
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Учитывает изменения своей команды окна сразу, не дожидаясь
    /// наблюдателя (повтор тем же событием наблюдателя безвреден): список
    /// заметок и индекс (задача 0.2-1.4; `Modified` — своя запись заметки).
    /// Заметки для индекса читаются после замка списка заметок.
    pub fn apply_own(&self, changes: &[TreeChange]) {
        let vault = &self.vault;
        let mut update = IndexUpdate::default();
        let writer = relink_phase!("own.writer_lock", self.note_update_guard());
        relink_phase!(
            "own.list",
            self.write_notes().apply_observed(
                changes,
                &|path| vault.note_created_ms(path),
                &mut |list, change| update.before(list, change),
            )
        );
        drop(writer);
        relink_phase!("own.index", self.index.update(vault, update));
    }

    /// Пишет `index.json` сразу — при закрытии окна после записи заметок
    /// (`windows::closing`, решение 67). Индекс строится или не менялся —
    /// не пишет; ошибка записи — молча.
    pub fn write_index_now(&self) {
        self.index.write_now(&self.vault);
    }
}

/// Хранилище окна и наблюдатель за его папкой. Наблюдатель останавливается,
/// когда запись удаляется из [`Core`] (окно закрыто).
struct WindowVault {
    open: Arc<OpenVault>,
    _watcher: Option<VaultWatcher>,
}

impl Drop for WindowVault {
    /// Окно отвязано от хранилища: потоки индекса выходят.
    fn drop(&mut self) {
        self.open.index.stop();
    }
}

/// Состояние ядра для команд (`Builder::manage`): список хранилищ и
/// хранилища, открытые в окнах. Окно видит только своё хранилище — по метке
/// окна, а не по параметру от интерфейса.
#[derive(Default)]
pub struct Core {
    registry: Arc<Registry>,
    windows: Mutex<HashMap<String, WindowVault>>,
    /// Открытия, которые идут сейчас: метка окна → номер открытия. Окно,
    /// закрытое во время открытия ([`Core::unbind_window`]), теряет запись —
    /// открытие это видит и не оставляет живого наблюдателя.
    opening: Mutex<HashMap<String, u64>>,
    next_opening: std::sync::atomic::AtomicU64,
    /// Закрытые окна. Метки окон не повторяются ([`crate::windows::new_label`]),
    /// поэтому закрытое окно остаётся закрытым навсегда: открытие, которое
    /// началось уже после отвязки окна (`unbind_window` раньше записи номера
    /// открытия), тоже это видит и не оставляет наблюдателя (обзор 1.7).
    closed: Mutex<std::collections::HashSet<String>>,
    /// Хранилища, которые сейчас открываются: идентификатор → метка окна
    /// ([`Core::claim_vault`]).
    pending: Arc<Mutex<HashMap<VaultId, String>>>,
    /// Метка окна «Управление хранилищами» (задача 2.8а), если оно открыто
    /// или создаётся. Окно управления одно; хранилище к нему не привязывается
    /// ([`Core::claim_vault`]).
    manager: Mutex<Option<String>>,
    /// Родительская папка, выбранная `folder_pick` в окне (метка → путь):
    /// `vault_create` принимает только её (задача 2.8б).
    picked_parents: Mutex<HashMap<String, std::path::PathBuf>>,
}

/// Окно «Управление хранилищами» для [`Core::reserve_manager`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagerSlot {
    /// Окно управления уже есть (или создаётся) с этой меткой.
    Existing(String),
    /// Окна нет: метка занята за новым окном, его нужно создать.
    New(String),
}

/// Почему хранилище нельзя занять для открытия в окне.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimRefused {
    /// Хранилище уже открыто или открывается в окне с этой меткой.
    OpenIn(String),
    /// В окне уже есть хранилище или идёт открытие.
    WindowBusy,
}

/// Хранилище занято открытием в окне; снимается при выходе из области
/// видимости (открытие закончилось успехом или ошибкой).
#[derive(Debug)]
pub struct VaultClaim {
    pending: Arc<Mutex<HashMap<VaultId, String>>>,
    id: VaultId,
}

impl Drop for VaultClaim {
    fn drop(&mut self) {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.id);
    }
}

impl std::fmt::Debug for Core {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Core").finish_non_exhaustive()
    }
}

impl Core {
    /// Состояние со списком хранилищ из профиля ОС.
    pub fn new(registry: Registry) -> Self {
        Self {
            registry: Arc::new(registry),
            ..Self::default()
        }
    }

    /// Список хранилищ.
    pub fn registry(&self) -> &Registry {
        &self.registry
    }

    /// Список хранилищ для потока вне async ([`blocking`]).
    pub fn shared_registry(&self) -> Arc<Registry> {
        Arc::clone(&self.registry)
    }

    fn windows(&self) -> std::sync::MutexGuard<'_, HashMap<String, WindowVault>> {
        self.windows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Связывает окно с уже открытым хранилищем без наблюдателя (тесты).
    pub fn bind_window(&self, window_label: &str, vault: OpenVault) {
        vault.relink.bind_window(window_label);
        self.windows().insert(
            window_label.to_owned(),
            WindowVault {
                open: Arc::new(vault),
                _watcher: None,
            },
        );
    }

    /// Открывает хранилище `root` в окне `window_label` — **одна функция
    /// открытия** для `vault_create`, `vault_open_folder` и `vault_open`
    /// (ревью 0.4). Зависимости передаются при открытии: общий журнал своих
    /// записей у хранилища и наблюдателя (`crate::own_writes`), события —
    /// только этому окну (`emit`). Блокирует поток (обход папки): вызывать
    /// через [`blocking`]. Прежнее хранилище окна закрывается.
    pub fn open_vault(
        &self,
        window_label: &str,
        summary: VaultSummary,
        root: &Path,
        emit: Arc<dyn Emit>,
    ) -> CoreResult<Arc<OpenVault>> {
        self.open_vault_with(window_label, summary, root, emit, None)
    }

    /// [`Core::open_vault`] с подменённой корзиной (тесты).
    pub(crate) fn open_vault_with(
        &self,
        window_label: &str,
        summary: VaultSummary,
        root: &Path,
        emit: Arc<dyn Emit>,
        trash: Option<TrashBackend>,
    ) -> CoreResult<Arc<OpenVault>> {
        self.open_vault_observed(window_label, summary, root, emit, trash, &|| {})
    }

    /// [`Core::open_vault_with`] с тестовым швом `before_notes`: вызывается
    /// после обхода папки, до записи списка заметок.
    pub(crate) fn open_vault_observed(
        &self,
        window_label: &str,
        summary: VaultSummary,
        root: &Path,
        emit: Arc<dyn Emit>,
        trash: Option<TrashBackend>,
        before_notes: &dyn Fn(),
    ) -> CoreResult<Arc<OpenVault>> {
        let token = self
            .next_opening
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        {
            let mut opening = self.opening_map();
            if self.is_closed(window_label) {
                return Err(CoreError::new(ErrorCode::NoVaultOpen));
            }
            opening.insert(window_label.to_owned(), token);
        }
        let result =
            self.build_window_vault(window_label, summary, root, emit, trash, before_notes);
        let mut windows = self.windows();
        let mut opening = self.opening_map();
        let still_open = opening.get(window_label) == Some(&token) && !self.is_closed(window_label);
        if still_open {
            opening.remove(window_label);
        }
        drop(opening);
        let entry = result?;
        if !still_open {
            // Окно закрыли, пока хранилище открывалось: наблюдатель
            // останавливается здесь же (вне замков), окно ничего не получает.
            drop(windows);
            drop(entry);
            return Err(CoreError::new(ErrorCode::NoVaultOpen));
        }
        let open = Arc::clone(&entry.open);
        let previous = windows.insert(window_label.to_owned(), entry);
        drop(windows);
        drop(previous);
        Ok(open)
    }

    /// Хранилище, наблюдатель и список заметок. Замок списка заметок
    /// берётся **до** обхода папки и держится до записи списка: события
    /// наблюдателя об изменениях во время открытия ждут и применяются уже к
    /// полному списку (повтор безвреден), а не затираются им.
    fn build_window_vault(
        &self,
        window_label: &str,
        summary: VaultSummary,
        root: &Path,
        emit: Arc<dyn Emit>,
        trash: Option<TrashBackend>,
        before_notes: &dyn Fn(),
    ) -> CoreResult<WindowVault> {
        let own_writes = OwnWrites::new();
        let vault = Vault::open_with(
            root,
            OpenOptions {
                own_writes: own_writes.clone(),
                trash,
            },
        )?;
        // Очередь планов — общая для всех окон этого хранилища.
        let relink = Relinker::for_root(vault.root());
        let open = Arc::new(OpenVault {
            summary,
            vault,
            notes: RwLock::default(),
            note_updates: Mutex::default(),
            shown: Mutex::default(),
            index: WindowIndex::new(),
            relink,
        });
        open.relink.bind_window(window_label);
        let initial_update = open.note_update_guard();
        let mut index = open.write_notes();
        let watcher = match VaultWatcher::start_with(
            open.vault.root(),
            own_writes,
            VaultEvents::new(Arc::clone(&open), Arc::clone(&emit)).into_sink(),
        ) {
            Ok(watcher) => watcher,
            Err(error) => {
                drop(index);
                return Err(error);
            }
        };
        let notes = open.vault.notes();
        before_notes();
        let indexed = notes.map(|notes| index.replace(notes));
        // Замок отпускается до возможной остановки наблюдателя: его поток
        // может ждать этот замок.
        drop(index);
        drop(initial_update);
        indexed?;
        // Индекс — в фоне: дерево файлов не ждёт его (С2-3.7).
        start_index(&open, emit);
        Ok(WindowVault {
            open,
            _watcher: Some(watcher),
        })
    }

    fn opening_map(&self) -> std::sync::MutexGuard<'_, HashMap<String, u64>> {
        self.opening
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Отвязывает окно от хранилища (окно закрыто): наблюдатель
    /// останавливается. Метка запоминается закрытой: открытие в этом окне,
    /// идущее сейчас или начатое позже, хранилище к нему не привяжет.
    pub fn unbind_window(&self, window_label: &str) {
        let mut windows = self.windows();
        let removed = windows.remove(window_label);
        {
            let mut opening = self.opening_map();
            self.closed
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(window_label.to_owned());
            opening.remove(window_label);
        }
        drop(windows);
        drop(removed);
        let mut manager = self.manager();
        if manager.as_deref() == Some(window_label) {
            *manager = None;
        }
        drop(manager);
        self.picked_parents
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(window_label);
    }

    fn manager(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.manager
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Метка окна «Управление хранилищами», если оно открыто.
    pub fn manager_label(&self) -> Option<String> {
        self.manager().clone()
    }

    /// Запоминает папку, выбранную `folder_pick` в окне `window_label`.
    pub fn remember_picked_parent(&self, window_label: &str, parent: std::path::PathBuf) {
        self.picked_parents
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(window_label.to_owned(), parent);
    }

    /// Папка, выбранная `folder_pick` в окне `window_label`.
    pub fn picked_parent(&self, window_label: &str) -> Option<std::path::PathBuf> {
        self.picked_parents
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(window_label)
            .cloned()
    }

    /// Окно `window_label` — окно «Управление хранилищами».
    pub fn is_manager(&self, window_label: &str) -> bool {
        self.manager().as_deref() == Some(window_label)
    }

    /// Окно управления уже есть — его метка; нет — метка `label` занимается
    /// за новым окном (одно окно управления даже при одновременных вызовах).
    /// Окно не создалось — [`Core::unbind_window`] снимает занятость.
    pub fn reserve_manager(&self, label: &str) -> ManagerSlot {
        let mut manager = self.manager();
        match manager.as_ref() {
            Some(existing) => ManagerSlot::Existing(existing.clone()),
            None => {
                *manager = Some(label.to_owned());
                ManagerSlot::New(label.to_owned())
            }
        }
    }

    fn is_closed(&self, window_label: &str) -> bool {
        self.closed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains(window_label)
    }

    /// Занимает хранилище `id` для открытия в окне `window_label`.
    /// - Хранилище уже открыто или открывается в каком-то окне —
    ///   [`ClaimRefused::OpenIn`] с меткой того окна: повторное открытие даёт
    ///   фокус, а не второе окно.
    /// - Окно `window_label` занято — в нём уже есть хранилище или идёт
    ///   открытие (ревью безопасности 1.3) — [`ClaimRefused::WindowBusy`]:
    ///   второе открытие не должно заменить первое. Окно «Управление
    ///   хранилищами» тоже всегда занято: хранилище открывается в новом окне.
    pub fn claim_vault(
        &self,
        id: &VaultId,
        window_label: &str,
    ) -> Result<VaultClaim, ClaimRefused> {
        let windows = self.windows();
        if let Some((label, _)) = windows
            .iter()
            .find(|(_, entry)| entry.open.summary.id == *id)
        {
            return Err(ClaimRefused::OpenIn(label.clone()));
        }
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(label) = pending.get(id) {
            return Err(ClaimRefused::OpenIn(label.clone()));
        }
        if windows.contains_key(window_label)
            || self.is_manager(window_label)
            || pending.values().any(|label| label == window_label)
            || self.opening_map().contains_key(window_label)
        {
            return Err(ClaimRefused::WindowBusy);
        }
        pending.insert(id.clone(), window_label.to_owned());
        Ok(VaultClaim {
            pending: Arc::clone(&self.pending),
            id: id.clone(),
        })
    }

    /// Хранилище окна, если оно открыто.
    pub fn window_vault(&self, window_label: &str) -> Option<Arc<OpenVault>> {
        self.windows()
            .get(window_label)
            .map(|entry| Arc::clone(&entry.open))
    }

    /// Окно, в котором открыто хранилище `id`.
    pub fn window_of_vault(&self, id: &VaultId) -> Option<String> {
        self.windows()
            .iter()
            .find(|(_, entry)| entry.open.summary.id == *id)
            .map(|(label, _)| label.clone())
    }

    /// Хранилище окна; не открыто — `no_vault_open`.
    pub fn require_vault(&self, window_label: &str) -> CoreResult<Arc<OpenVault>> {
        self.window_vault(window_label)
            .ok_or_else(|| CoreError::new(ErrorCode::NoVaultOpen))
    }
}

/// Закрытие окна (`Builder::on_window_event`): запись ввода перед закрытием
/// и размер окна — [`crate::windows::closing`] (задачи 0.7, 1.3); отвязка
/// уничтоженного окна от хранилища. Наблюдатель останавливается в отдельном
/// потоке: остановка ждёт конца текущей сверки, а главный поток ждать не
/// должен.
pub fn on_window_event<R: tauri::Runtime>(window: &tauri::Window<R>, event: &tauri::WindowEvent) {
    use tauri::Manager;
    crate::windows::closing::on_window_event(window, event);
    if matches!(event, tauri::WindowEvent::Destroyed) {
        let app = window.app_handle().clone();
        let label = window.label().to_owned();
        std::thread::spawn(move || {
            if let Some(core) = app.try_state::<Core>() {
                core.unbind_window(&label);
            }
        });
    }
}

/// Выполняет блокирующую работу (диск, корзина, диалоги, поиск по большому
/// списку) в отдельном потоке (`spawn_blocking`), не занимая рабочие потоки
/// async.
pub async fn blocking<T, F>(work: F) -> CoreResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CoreResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| CoreError::new(ErrorCode::IoFailed))?
}

/// Путь от интерфейса: пределы ([`limits::path`], `invalid_argument` с
/// именем поля) и правила каждого компонента (`VaultPath::check`:
/// `..`, `.`, разделители, `:`, зарезервированные имена — `invalid_path`).
pub fn checked_path(path: &VaultPath, field: &str) -> CoreResult<()> {
    limits::path(path, field)?;
    path.check()
}

/// Новое имя элемента от интерфейса: предел длины и правила имён с той же
/// причиной, что у `name_check` (`vault::entry_name_problem`).
pub fn check_entry_name(name: &str, field: &str) -> CoreResult<()> {
    limits::name(name, field)?;
    match crate::vault::entry_name_problem(name) {
        Some(problem) => Err(CoreError::invalid_name(problem)),
        None => Ok(()),
    }
}
