//! Команды обновления ссылок (0.2 «Связи», С2-3.5, С2-3.6, С2-5.4, С2-5.5).
//!
//! Интерфейс не может попросить ядро переписать произвольный файл: план
//! переписывания всегда считает ядро, интерфейс получает только число
//! заметок и ссылок и непрозрачный знак плана ([`RelinkToken`]) и может лишь
//! подтвердить или отклонить план (С2-6 «Граница»). Списка файлов в запросах
//! нет, лишнее поле отклоняется (`deny_unknown_fields`).
//!
//! Порядок для переименования в приложении (С2-5.4): `relink_preview` →
//! ответ пользователя → `entry_rename`/`entry_move` с `links: update` и
//! знаком → событие `links:flush-requested` → `links_flush_done` → файл
//! переименован → ссылки переписаны → ответ с `relink` и `links:updated`.
//!
//! Порядок (С2-5.4 «Порядок для переименования в приложении», задача
//! 0.2-4.6): знак предпросмотра проверяется до любого действия; планы одного
//! хранилища выполняются строго по очереди, общей для всех окон одного
//! хранилища (журнал `link-update.json` один, [`Relinker::serial`]); ввод
//! открытых заметок записывается **до** расчёта плана и переименования
//! (инвариант 4) — без ответа окна за [`FLUSH_TIMEOUT`] или с ответом «не
//! записано» переименование не выполняется (`io_failed`, знак остаётся
//! действующим); не удалось переименовать — ни один файл не переписан. План считается заново по индексу и списку заметок
//! после записи ввода: состав заметок или ссылки могли измениться после
//! предпросмотра (тот же план, если ничего не менялось).
//!
//! Итог — одно событие `links:updated` (уведомление показывается только по
//! нему), `note:changed` для каждой переписанной заметки (своя запись ядра
//! не приходит от наблюдателя), ход — `links:progress` не чаще
//! [`limits::MAX_EVENTS_PER_SEC`] раз в секунду.
//!
//! Внешние переименования (Проводник, задача 0.2-6.1) — [`ExternalRenames`]:
//! свой поток, та же очередь планов, вопрос `links:pending` или сразу
//! обновление; ответ — [`relink_answer`].
//!
//! Повторы имён (задача 0.2-6.2) — [`DuplicateWatch`]: пачка изменений
//! состава заметок, затишье, та же очередь планов, сразу или вопрос
//! `links:pending {reason: duplicate}`; ответ — [`relink_answer`].
//!
//! Доделка после сбоя ([`resume_after_reconcile`]) — при открытии хранилища
//! после сверки индекса и до того, как индекс станет годен для
//! переименований с обновлением ссылок (признак `reconciled`).

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{Manager, Runtime, State, Window};

use super::error::{CoreError, CoreResult, ErrorCode};
use super::events::{
    LinksFlushRequestedPayload, LinksPendingPayload, LinksProgressPayload, LinksUpdateReason,
    LinksUpdatedPayload, NoteChangedPayload, PathRename, PendingReason, RelinkFailure,
    RelinkFailureReason, RelinkOutcome, TreeChange, event,
};
use super::files::EntryMovedResponse;
use super::index_cmds::{IndexProgress, IndexReply, Throttle};
use super::limits;
use super::settings::RenameLinks;
use super::types::{RelinkToken, VaultPath};
use super::{Core, NoteList, OpenVault, blocking, check_entry_name, checked_path};
use crate::events::{Emit, WindowEmitter, send};
use crate::links::Links;
use crate::relink::duplicates::{self, Batch, Found, Prepared};
use crate::relink::tokens::{self, Tokens};
use crate::relink::{self, RelinkPlan, RunReport};
use crate::vault::NoteRef;

/// Запрос `relink_preview`: какое переименование или перемещение
/// пользователь собирается сделать. В JSON — поле `op`:
/// `{ "op": "rename", "path": [...], "new_name": "..." }` или
/// `{ "op": "move", "path": [...], "new_dir": [...] }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum RelinkPreviewRequest {
    /// Переименование заметки или папки (параметры как у `entry_rename`).
    Rename {
        /// Что переименовать.
        path: VaultPath,
        /// Новое полное имя, как на диске (для заметки — с `.md`).
        new_name: String,
    },
    /// Перемещение заметки или папки (параметры как у `entry_move`).
    Move {
        /// Что переместить.
        path: VaultPath,
        /// Папка назначения (`[]` — корень).
        new_dir: VaultPath,
    },
}

/// Предпросмотр обновления ссылок (`relink_preview`, вариант `ready`).
/// `notes: 0` — переписывать нечего: интерфейс переименовывает сразу, без
/// окна и с `links: keep` (С2-3.5). Уточнение ссылок при повторе имени,
/// вызванное этим переименованием, в числа не входит и от ответа не зависит
/// (план 0.2, Т6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RelinkPreview {
    /// Сколько заметок ссылается на переименуемое (будут переписаны).
    pub notes: u32,
    /// Сколько ссылок будет переписано.
    pub links: u32,
    /// Знак плана для `entry_rename`/`entry_move` с `links: update`.
    pub token: RelinkToken,
}

/// Запрос `relink_answer`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RelinkAnswerRequest {
    /// Знак из `links:pending` (вопрос о внешних переименованиях или о
    /// повторах имён) или `retry_token` из `links:updated`/`relink`
    /// («Повторить», решение 115).
    pub token: RelinkToken,
    /// `true` — «Обновить ссылки», «Уточнить», «Повторить»; `false` — «Не
    /// обновлять», «Не трогать» (план отбрасывается).
    pub apply: bool,
}

/// Запрос `links_flush_done`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinksFlushDoneRequest {
    /// Знак из `links:flush-requested`.
    pub token: RelinkToken,
    /// `true` — несохранённый ввод всех заметок окна записан; `false` —
    /// записать не удалось: ссылки не переписываются, как и без ответа за
    /// 10 с (инвариант 4).
    pub saved: bool,
}

/// Проверка операции предпросмотра — те же правила, что у `entry_rename` и
/// `entry_move`.
fn check_preview(request: &RelinkPreviewRequest) -> CoreResult<()> {
    match request {
        RelinkPreviewRequest::Rename { path, new_name } => {
            checked_path(path, "path")?;
            check_entry_name(new_name, "new_name")?;
            let old_name = path
                .file_name()
                .ok_or_else(|| CoreError::invalid_argument("path"))?;
            match crate::names::check_rename_keeps_kind(old_name, new_name) {
                Some(problem) => Err(CoreError::invalid_name(problem)),
                None => Ok(()),
            }
        }
        RelinkPreviewRequest::Move { path, new_dir } => {
            checked_path(path, "path")?;
            if path.components().is_empty() {
                return Err(CoreError::invalid_argument("path"));
            }
            checked_path(new_dir, "new_dir")
        }
    }
}

/// Сколько окно записывает несохранённый ввод перед переписыванием
/// (С2-5.4, шаг 2; как при закрытии окна).
pub const FLUSH_TIMEOUT: Duration = Duration::from_secs(10);

/// Что стоит за знаком плана, выданным окну.
#[derive(Debug)]
pub enum Grant {
    /// Предпросмотр: переименование или перемещение, на которое пользователь
    /// отвечает. План по нему ядро считает само, заново при выполнении.
    Preview(PathRename),
    /// «Повторить» (решение 115): план повтора — только заметки с `busy` и
    /// `io` — и переименования исходного плана (для журнала и
    /// `links:updated`).
    Retry {
        /// План повтора.
        plan: RelinkPlan,
        /// Переименования исходного плана.
        renames: Vec<PathRename>,
    },
}

/// Очереди планов по хранилищам: путь корня → общий замок. Окно закрыли и
/// сразу открыли снова — новое окно получает тот же замок, пока старое
/// выполнение его держит (запись живёт, пока жив хоть один `Arc`).
static QUEUES: LazyLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = LazyLock::new(Mutex::default);

/// Общая очередь планов хранилища с корнем `root` (путь уже канонический —
/// `Vault::root`).
fn queue_for(root: &Path) -> Arc<Mutex<()>> {
    let mut queues = QUEUES.lock().unwrap_or_else(PoisonError::into_inner);
    queues.retain(|_, queue| queue.strong_count() > 0);
    if let Some(queue) = queues.get(root).and_then(Weak::upgrade) {
        return queue;
    }
    let queue = Arc::new(Mutex::new(()));
    queues.insert(root.to_path_buf(), Arc::downgrade(&queue));
    queue
}

/// Знак предпросмотра, взятый для выполнения: его можно вернуть, если
/// выполнение не началось ([`Relinker::restore_preview`]).
#[derive(Debug)]
pub struct PreviewTicket {
    token: RelinkToken,
    issued: Instant,
}

impl PreviewTicket {
    /// Знак (для `links:progress`).
    pub fn token(&self) -> &RelinkToken {
        &self.token
    }
}

/// Обновление ссылок в работе окна хранилища: знаки планов, ожидание
/// записи ввода, очередь планов.
#[derive(Debug)]
pub struct Relinker {
    /// Окно хранилища — знаки привязаны к нему.
    window: OnceLock<String>,
    /// Знаки предпросмотра и повтора.
    grants: Tokens<Grant>,
    /// Ожидания записи ввода: знак → ответ окна (`None` — ещё нет).
    flushes: Mutex<HashMap<String, Option<bool>>>,
    flushed: Condvar,
    /// Планы и переименования — строго по очереди, общей для всех окон
    /// одного хранилища ([`queue_for`]).
    serial: Arc<Mutex<()>>,
    /// Предел ожидания записи ввода ([`FLUSH_TIMEOUT`]; в тестах короче).
    flush_timeout: Mutex<Duration>,
    /// Неотвеченная цепочка внешних переименований и погашенные знаки
    /// (задача 0.2-6.1).
    external: Mutex<ExternalAsks>,
    /// Пачка изменений состава заметок для уточнения повторов имён (задача
    /// 0.2-6.2): её пополняет поток наблюдателя, закрывает [`DuplicateWatch`].
    duplicates: Arc<DuplicateShared>,
    /// Неотвеченный вопрос о повторах имён и погашенные знаки.
    duplicate_asks: Mutex<DuplicateAsks>,
}

impl Default for Relinker {
    fn default() -> Self {
        Self {
            window: OnceLock::new(),
            grants: Tokens::default(),
            flushes: Mutex::default(),
            flushed: Condvar::new(),
            serial: Arc::new(Mutex::new(())),
            flush_timeout: Mutex::new(FLUSH_TIMEOUT),
            external: Mutex::default(),
            duplicates: Arc::default(),
            duplicate_asks: Mutex::default(),
        }
    }
}

/// Предел переименований в очереди внешних переименований и в неотвеченной
/// цепочке. Лишние — сбой `conflict` в `links:updated`, не тихая потеря.
pub const MAX_EXTERNAL_RENAMES: usize = 100_000;

/// Сколько погашенных знаков внешних переименований помнится.
const STALE_EXTERNAL_TOKENS: usize = 64;

/// Неотвеченная цепочка внешних переименований окна: вопрос
/// `links:pending` или «Повторить» после внешнего переименования. Одна на
/// окно: каждая новая пачка присоединяет её к себе (старый знак гасится),
/// поэтому ни одно переименование не остаётся без ответа молча.
#[derive(Debug)]
struct ExternalChain {
    token: RelinkToken,
    renames: Vec<PathRename>,
    issued: Instant,
}

/// Внешние переименования окна, ждущие ответа. Хранятся отдельно от знаков
/// [`Tokens`]: их не вытесняет предел знаков, а просроченный или погашенный
/// знак не теряет цепочку — по нему ядро заново считает план и задаёт
/// свежий вопрос.
#[derive(Debug, Default)]
struct ExternalAsks {
    open: Option<ExternalChain>,
    /// Погашенные знаки цепочек (присоединены к новой пачке, предъявлены
    /// чужим окном) — не больше [`STALE_EXTERNAL_TOKENS`].
    stale: VecDeque<RelinkToken>,
    /// Сдвиг часов для тестов просрочки.
    #[cfg(test)]
    skew: Duration,
}

impl ExternalAsks {
    fn now(&self) -> Instant {
        #[cfg(test)]
        {
            Instant::now() + self.skew
        }
        #[cfg(not(test))]
        {
            Instant::now()
        }
    }

    fn retire(&mut self, token: RelinkToken) {
        self.stale.push_back(token);
        while self.stale.len() > STALE_EXTERNAL_TOKENS {
            self.stale.pop_front();
        }
    }
}

/// Что стоит за знаком, предъявленным в `relink_answer`, среди внешних
/// переименований.
enum ExternalAnswer {
    /// Знак неотвеченной цепочки (цепочка взята).
    Open {
        renames: Vec<PathRename>,
        expired: bool,
    },
    /// Погашенный знак.
    Stale,
    /// Знак внешних переименований, предъявленный чужим окном (погашен).
    Foreign,
    /// Не знак внешних переименований.
    Unknown,
}

impl Relinker {
    /// Обновление ссылок хранилища с корнем `root`: очередь планов — общая
    /// для всех окон этого хранилища.
    pub fn for_root(root: &Path) -> Self {
        Self {
            serial: queue_for(root),
            ..Self::default()
        }
    }

    /// Привязка к окну хранилища (один раз, при открытии).
    pub fn bind_window(&self, label: &str) {
        let _ = self.window.set(label.to_owned());
    }

    /// Окно хранилища; не привязано — пустая строка (такой метки у окон нет,
    /// знак не примет никто).
    fn window(&self) -> &str {
        self.window.get().map_or("", String::as_str)
    }

    /// Очередь планов хранилища: держится от записи ввода до
    /// `links:updated`; переименования без обновления ссылок тоже ждут её.
    pub fn serial(&self) -> MutexGuard<'_, ()> {
        self.serial.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn flushes(&self) -> MutexGuard<'_, HashMap<String, Option<bool>>> {
        self.flushes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Знак окну хранилища.
    fn issue(&self, grant: Grant) -> CoreResult<RelinkToken> {
        self.grants.issue(self.window(), grant)
    }

    /// Знак, предъявленный окном `window`: то, что за ним стоит. Неизвестный,
    /// использованный, чужой или просроченный — `invalid_argument` с полем
    /// `field`. Знак сгорает при любом предъявлении.
    fn take(&self, window: &str, token: &RelinkToken, field: &str) -> CoreResult<Grant> {
        limits::token(token, field)?;
        if window != self.window() {
            // Знак сгорает и здесь.
            let _ = self.grants.take(window, token);
            return Err(CoreError::invalid_argument(field));
        }
        self.grants
            .take(window, token)
            .ok_or_else(|| CoreError::invalid_argument(field))
    }

    /// Знак предпросмотра для переименования `rename`: выдан этому окну, не
    /// просрочен, не использован и выдан **для этого же** переименования
    /// (иначе — `invalid_argument`, `token`).
    pub fn take_preview(
        &self,
        window: &str,
        token: &RelinkToken,
        rename: &PathRename,
    ) -> CoreResult<PreviewTicket> {
        let refused = || CoreError::invalid_argument("token");
        limits::token(token, "token")?;
        if window != self.window() {
            let _ = self.grants.take(window, token);
            return Err(refused());
        }
        match self.grants.take_issued(window, token).ok_or_else(refused)? {
            (Grant::Preview(previewed), issued) if previewed == *rename => Ok(PreviewTicket {
                token: token.clone(),
                issued,
            }),
            _ => Err(refused()),
        }
    }

    /// Возвращает знак предпросмотра, по которому ничего не сделано (ввод не
    /// записан): тот же знак, то же переименование, прежний срок — окно
    /// может попробовать снова.
    fn restore_preview(&self, ticket: PreviewTicket, rename: &PathRename) {
        self.grants.restore(
            self.window(),
            &ticket.token,
            Grant::Preview(rename.clone()),
            ticket.issued,
        );
    }

    /// Окно записывает несохранённый ввод всех своих заметок:
    /// `links:flush-requested` и ожидание `links_flush_done` не дольше
    /// предела. `true` — записано; `false` — не записано или нет ответа.
    /// Блокирует поток.
    pub fn flush(&self, emit: &dyn Emit) -> bool {
        let Ok(token) = tokens::fresh() else {
            return false;
        };
        let timeout = *self
            .flush_timeout
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        self.flushes().insert(token.0.clone(), None);
        send(
            emit,
            event::LINKS_FLUSH_REQUESTED,
            &LinksFlushRequestedPayload {
                token: token.clone(),
            },
        );
        let deadline = Instant::now() + timeout;
        let mut flushes = self.flushes();
        loop {
            if let Some(Some(saved)) = flushes.get(&token.0) {
                let saved = *saved;
                flushes.remove(&token.0);
                return saved;
            }
            let now = Instant::now();
            if now >= deadline {
                // Поздний ответ получит `invalid_argument`.
                flushes.remove(&token.0);
                return false;
            }
            flushes = self
                .flushed
                .wait_timeout(flushes, deadline - now)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    /// Ответ окна на `links:flush-requested`. Знака нет среди ожиданий
    /// (неизвестный, поздний, уже отвеченный) — `false`.
    pub fn flush_done(&self, token: &RelinkToken, saved: bool) -> bool {
        let mut flushes = self.flushes();
        match flushes.get_mut(&token.0) {
            Some(answer @ None) => {
                *answer = Some(saved);
                drop(flushes);
                self.flushed.notify_all();
                true
            }
            _ => false,
        }
    }

    /// Занять очередь планов (тесты).
    #[cfg(test)]
    pub fn lock_queue(&self) -> MutexGuard<'_, ()> {
        self.serial()
    }

    /// Очередь занята (тесты).
    #[cfg(test)]
    pub fn queue_busy(&self) -> bool {
        self.serial.try_lock().is_err()
    }

    /// Затишье пачки повторов имён (тесты).
    #[cfg(test)]
    pub fn set_duplicate_quiet(&self, quiet: Duration) {
        self.duplicates.lock().quiet = quiet;
    }

    /// Пачка изменений состава заметок (повторы имён, задача 0.2-6.2).
    pub fn duplicates(&self) -> &DuplicateShared {
        &self.duplicates
    }

    fn duplicate_asks(&self) -> MutexGuard<'_, DuplicateAsks> {
        self.duplicate_asks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Неотвеченный вопрос о повторах имён на пачку `batch` с новым знаком;
    /// прежний знак (если был) гасится. `unfixable` — заметки со ссылками,
    /// которые уточнить нельзя: о них сообщается и при «Не трогать».
    fn open_duplicate_ask(
        &self,
        batch: Batch,
        unfixable: Vec<VaultPath>,
    ) -> CoreResult<RelinkToken> {
        let token = tokens::fresh()?;
        let issued = self.asks().now();
        let mut asks = self.duplicate_asks();
        if let Some(old) = asks.open.replace(DuplicateAsk {
            token: token.clone(),
            batch,
            unfixable,
            issued,
        }) {
            asks.retire(old.token);
        }
        Ok(token)
    }

    /// Забирает неотвеченный вопрос о повторах (его знак гасится): следующая
    /// пачка присоединяет его к себе.
    fn take_duplicate_ask(&self) -> Option<Batch> {
        let mut asks = self.duplicate_asks();
        let ask = asks.open.take()?;
        asks.retire(ask.token);
        Some(ask.batch)
    }

    /// Знак `token`, предъявленный окном `window`, среди вопросов о повторах
    /// имён. Знак открытого вопроса, предъявленный своим окном, забирает его.
    fn answer_duplicate(&self, window: &str, token: &RelinkToken) -> DuplicateAnswer {
        let now = self.asks().now();
        let mut asks = self.duplicate_asks();
        let is_open = asks.open.as_ref().is_some_and(|a| a.token == *token);
        let stale_at = asks.stale.iter().position(|t| t == token);
        if !is_open && stale_at.is_none() {
            return DuplicateAnswer::Unknown;
        }
        if window != self.window() {
            if is_open && let Some(ask) = asks.open.as_mut() {
                let burnt = std::mem::replace(&mut ask.token, RelinkToken(String::new()));
                asks.retire(burnt);
            }
            return DuplicateAnswer::Foreign;
        }
        if let Some(at) = stale_at {
            asks.stale.remove(at);
            return DuplicateAnswer::Stale;
        }
        match asks.open.take() {
            Some(ask) => DuplicateAnswer::Open {
                expired: now.saturating_duration_since(ask.issued) >= tokens::TTL,
                batch: ask.batch,
                unfixable: ask.unfixable,
            },
            None => DuplicateAnswer::Unknown,
        }
    }

    /// Предел ожидания записи ввода (тесты).
    #[cfg(test)]
    pub fn set_flush_timeout(&self, timeout: Duration) {
        *self
            .flush_timeout
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = timeout;
    }

    /// Часы знаков уходят вперёд (тесты просрочки).
    #[cfg(test)]
    pub fn advance_tokens(&self, by: Duration) {
        self.grants.advance(by);
        self.asks().skew += by;
    }

    fn asks(&self) -> MutexGuard<'_, ExternalAsks> {
        self.external.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Неотвеченная цепочка внешних переименований с новым знаком;
    /// прежний знак (если был) гасится. Генератор знаков недоступен —
    /// `io_failed`.
    fn open_chain(&self, renames: Vec<PathRename>) -> CoreResult<RelinkToken> {
        let token = tokens::fresh()?;
        let mut asks = self.asks();
        let issued = asks.now();
        if let Some(old) = asks.open.replace(ExternalChain {
            token: token.clone(),
            renames,
            issued,
        }) {
            asks.retire(old.token);
        }
        Ok(token)
    }

    /// Забирает неотвеченную цепочку (её знак гасится): новая пачка
    /// присоединяет её к себе.
    fn take_chain(&self) -> Option<Vec<PathRename>> {
        let mut asks = self.asks();
        let chain = asks.open.take()?;
        asks.retire(chain.token);
        Some(chain.renames)
    }

    /// Знак `token`, предъявленный окном `window`, среди внешних
    /// переименований. Знак открытой цепочки, предъявленный своим окном,
    /// забирает её (одноразовый).
    fn answer_external(&self, window: &str, token: &RelinkToken) -> ExternalAnswer {
        let mut asks = self.asks();
        let now = asks.now();
        let is_open = asks.open.as_ref().is_some_and(|c| c.token == *token);
        let stale_at = asks.stale.iter().position(|t| t == token);
        if !is_open && stale_at.is_none() {
            return ExternalAnswer::Unknown;
        }
        if window != self.window() {
            if is_open && let Some(chain) = asks.open.as_mut() {
                // Знак сгорает, цепочка остаётся: своё окно по сгоревшему
                // знаку получит свежий вопрос.
                let burnt = std::mem::replace(&mut chain.token, RelinkToken(String::new()));
                asks.retire(burnt);
            }
            return ExternalAnswer::Foreign;
        }
        if let Some(at) = stale_at {
            asks.stale.remove(at);
            return ExternalAnswer::Stale;
        }
        match asks.open.take() {
            Some(chain) => ExternalAnswer::Open {
                expired: now.saturating_duration_since(chain.issued) >= tokens::TTL,
                renames: chain.renames,
            },
            None => ExternalAnswer::Unknown,
        }
    }
}

/// Путь после переименования `path` в `new_name` (та же папка).
pub fn renamed_path(path: &VaultPath, new_name: &str) -> VaultPath {
    let parent = &path.components()[..path.components().len().saturating_sub(1)];
    VaultPath::from_components(parent.iter().cloned().chain([new_name.to_owned()]))
}

/// Путь после перемещения `path` в папку `new_dir`.
pub fn moved_path(path: &VaultPath, new_dir: &VaultPath) -> VaultPath {
    VaultPath::from_components(
        new_dir
            .components()
            .iter()
            .cloned()
            .chain(path.file_name().map(str::to_owned)),
    )
}

impl RelinkPreviewRequest {
    /// Переименование «откуда → куда» этой операции.
    pub fn rename(&self) -> PathRename {
        match self {
            Self::Rename { path, new_name } => PathRename {
                from: path.clone(),
                to: renamed_path(path, new_name),
            },
            Self::Move { path, new_dir } => PathRename {
                from: path.clone(),
                to: moved_path(path, new_dir),
            },
        }
    }
}

/// План для переименования `rename` по индексу и списку заметок сейчас —
/// под замками «список заметок → индекс», без чтения диска; план отдаётся
/// без ссылок на общее состояние. Не заметка и папка без заметок — пустой
/// план (переписывать нечего, это не сбой).
fn plan_for(open: &OpenVault, rename: &PathRename) -> RelinkPlan {
    let list = open.read_notes();
    if list.notes_under(&rename.from).is_empty() {
        return RelinkPlan::default();
    }
    open.index
        .with_index(|index| relink::plan(index, list.links(), std::slice::from_ref(rename), &[]))
}

/// `links:progress` не чаще [`limits::MAX_EVENTS_PER_SEC`] раз в секунду.
pub struct ProgressEvents<'a> {
    emit: &'a dyn Emit,
    token: Option<RelinkToken>,
    gate: Throttle,
}

impl<'a> ProgressEvents<'a> {
    /// Ход плана со знаком `token` (если план выдавался окну) — в `emit`.
    pub fn new(emit: &'a dyn Emit, token: Option<RelinkToken>) -> Self {
        Self {
            emit,
            token,
            gate: Throttle::new(Duration::from_millis(
                1_000 / u64::from(limits::MAX_EVENTS_PER_SEC),
            )),
        }
    }

    /// Обработано `done` из `total` к моменту `now`. Чаще предела — молча
    /// пропускается: конец хода обозначает `links:updated`.
    pub fn on(&mut self, done: usize, total: usize, now: Instant) {
        if total == 0 || !self.gate.try_fire(now) {
            return;
        }
        let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
        send(
            self.emit,
            event::LINKS_PROGRESS,
            &LinksProgressPayload {
                token: self.token.clone(),
                done: count(done),
                total: count(total),
            },
        );
    }
}

/// Снимок текущих правил разрешения ссылок для выполнения плана.
fn current_links(open: &OpenVault) -> Arc<Links> {
    open.read_notes().links_snapshot()
}

/// Итог выполнения: индекс перечитывает переписанные заметки, окну —
/// `note:changed` по каждой и одно `links:updated`; знак повтора — если
/// есть заметки с `busy`/`io`.
fn publish(
    open: &OpenVault,
    emit: &dyn Emit,
    report: &RunReport,
    renames: &[PathRename],
    reason: LinksUpdateReason,
    retry: &dyn Fn(&RelinkPlan) -> Option<RelinkToken>,
    extra: Vec<RelinkFailure>,
) -> RelinkOutcome {
    let changes: Vec<TreeChange> = report
        .updated
        .iter()
        .map(|(path, _)| TreeChange::Modified { path: path.clone() })
        .collect();
    relink_phase!("publish.apply_own", open.apply_own(&changes));
    relink_phase!("publish.events", {
        for (path, version) in &report.updated {
            send(
                emit,
                event::NOTE_CHANGED,
                &NoteChangedPayload {
                    path: path.clone(),
                    version: version.clone(),
                },
            );
        }
    });
    let retry_token = if report.retry.notes.is_empty() {
        None
    } else {
        retry(&report.retry)
    };
    let mut outcome = report.outcome(retry_token);
    outcome.failed.extend(extra);
    send(
        emit,
        event::LINKS_UPDATED,
        &LinksUpdatedPayload::new(reason, outcome.clone(), renames),
    );
    outcome
}

/// Выполняет план `plan` (очередь планов уже занята, ввод записан):
/// переписывание и [`publish`]. Пустой план — ничего не пишется, событий
/// нет.
fn execute(
    open: &OpenVault,
    emit: &dyn Emit,
    plan: &RelinkPlan,
    renames: &[PathRename],
    reason: LinksUpdateReason,
    token: Option<RelinkToken>,
) -> RelinkOutcome {
    if plan.is_empty() {
        return RelinkOutcome::default();
    }
    let report = relink_phase!("command.run", run_plan(open, emit, plan, renames, token));
    let retry = |plan: &RelinkPlan| {
        open.relink
            .issue(Grant::Retry {
                plan: plan.clone(),
                renames: renames.to_vec(),
            })
            .ok()
    };
    relink_phase!(
        "command.publish",
        publish(open, emit, &report, renames, reason, &retry, Vec::new())
    )
}

/// Переписывание по плану с ходом `links:progress`.
fn run_plan(
    open: &OpenVault,
    emit: &dyn Emit,
    plan: &RelinkPlan,
    renames: &[PathRename],
    token: Option<RelinkToken>,
) -> RunReport {
    let after = current_links(open);
    let mut progress = ProgressEvents::new(emit, token);
    relink::run(
        &open.vault,
        &after.view(),
        plan,
        renames,
        &mut |done, total| progress.on(done, total, Instant::now()),
    )
}

/// Ошибка «ввод окна не записан» (`io_failed`): переименование не
/// выполнено, на диске ничего не изменилось.
fn flush_failed() -> CoreError {
    CoreError::new(ErrorCode::IoFailed)
}

/// Переименование или перемещение с обновлением ссылок (`entry_rename`,
/// `entry_move` с `links: update`; знак уже взят — `ticket`): очередь планов
/// → запись ввода → план → `act` (переименование на диске) → переписывание.
///
/// Ввод не записан (окно ответило «не записано» или не ответило за
/// предел) — переименование **не выполняется** (С2-5.4: запись ввода
/// раньше переименования; решение 114: ссылки ни на миг не ведут не туда),
/// ответ — `io_failed`, на диске ничего не изменилось, знак предпросмотра
/// возвращается действующим с прежним сроком. `act` не удался — его
/// ошибка, ни один файл не переписан. Блокирует поток.
pub fn rename_with_links(
    open: &OpenVault,
    emit: &dyn Emit,
    rename: &PathRename,
    ticket: PreviewTicket,
    act: impl FnOnce() -> CoreResult<VaultPath>,
) -> CoreResult<EntryMovedResponse> {
    let _serial = relink_phase!("command.serial", open.relink.serial());
    if !relink_phase!("command.flush", open.relink.flush(emit)) {
        open.relink.restore_preview(ticket, rename);
        return Err(flush_failed());
    }
    // План — после записи ввода: записанный ввод мог добавить ссылки.
    let plan = relink_phase!("command.plan", plan_for(open, rename));
    let path = relink_phase!("command.rename", act())?;
    relink_phase!(
        "command.apply_rename",
        open.apply_own(&[TreeChange::Renamed {
            from: rename.from.clone(),
            to: path.clone(),
        }])
    );
    let renames = [PathRename {
        from: rename.from.clone(),
        to: path.clone(),
    }];
    let relink = execute(
        open,
        emit,
        &plan,
        &renames,
        LinksUpdateReason::Rename,
        Some(ticket.token().clone()),
    );
    Ok(EntryMovedResponse {
        path,
        relink: Some(relink),
    })
}

/// Ввод окна не записан, а переименование уже на диске («Повторить» или
/// внешнее переименование): ни одна заметка не переписана, но это не
/// теряется молча — `links:updated` (`reason`) с заметками плана как `busy`
/// (их можно повторить) и знаком повтора на этот план.
fn not_started(
    open: &OpenVault,
    emit: &dyn Emit,
    plan: RelinkPlan,
    renames: &[PathRename],
    reason: LinksUpdateReason,
) {
    let busy = busy_failures(&plan);
    let retry_token = open
        .relink
        .issue(Grant::Retry {
            plan,
            renames: renames.to_vec(),
        })
        .ok();
    send_updated(emit, reason, busy, retry_token, renames);
}

/// Заметки плана как `busy` (ввод не записан, ничего не переписано).
fn busy_failures(plan: &RelinkPlan) -> Vec<RelinkFailure> {
    plan.notes
        .iter()
        .map(|note| RelinkFailure {
            path: note.path.clone(),
            reason: RelinkFailureReason::Busy,
        })
        .collect()
}

/// `links:updated` без переписанных заметок.
fn send_updated(
    emit: &dyn Emit,
    reason: LinksUpdateReason,
    failed: Vec<RelinkFailure>,
    retry_token: Option<RelinkToken>,
    renames: &[PathRename],
) {
    let outcome = RelinkOutcome {
        updated: 0,
        failed,
        retry_token,
    };
    send(
        emit,
        event::LINKS_UPDATED,
        &LinksUpdatedPayload::new(reason, outcome, renames),
    );
}

/// Сколько поток внешних переименований ждёт между проверками готовности
/// индекса.
const READY_POLL: Duration = Duration::from_millis(50);

/// Внешние переименования хранилища (задача 0.2-6.1; С2-3.5 «в
/// Проводнике», Р10, решение 110): пачки наблюдателя — в свой поток, чтобы
/// поток наблюдателя не ждал ни индекса, ни очереди планов, ни записи ввода
/// окна.
///
/// Поток берёт пачки (подтверждённые внешние переименования заметок,
/// [`relink::external::confirmed`]) и:
/// 1. ждёт, пока индекс сверен ([`WindowIndex::ready_for_relink`](super::WindowIndex::ready_for_relink));
///    пачки, пришедшие за это время, присоединяются (очередь — одна
///    цепочка переименований не длиннее [`MAX_EXTERNAL_RENAMES`]; лишние —
///    сбой `conflict`, не тихая потеря);
/// 2. занимает общую очередь планов хранилища ([`Relinker::serial`]) — там
///    же переименования приложения, повторы и доделка; забирает всё, что
///    пришло, и присоединяет неотвеченную цепочку окна (вопрос или
///    «Повторить» прошлых пачек — их знак гасится);
/// 3. считает план по снимку списка заметок и индексу
///    ([`relink::external::plan`]); переписывать нечего — ничего не делает,
///    кроме сообщения о выпавших переименованиях (`conflict`);
/// 4. «Всегда спрашивать» — один `links:pending {reason: external_rename}`
///    на всю цепочку, ответ — `relink_answer`; «Всегда обновлять» — сразу
///    [`apply_external`].
///
/// Пачка отправляется под замком списка заметок, в котором уже применена
/// (`VaultEvents`): список, который видит поток, никогда не опережает его
/// очередь. Поток выходит, когда закрыто окно (наблюдатель остановлен или
/// хранилище окна освобождено).
pub struct ExternalRenames {
    shared: Arc<ExternalInbox>,
}

/// Очередь внешних переименований: одна цепочка по порядку пачек.
#[derive(Default)]
struct ExternalInbox {
    queue: Mutex<Queued>,
    wake: Condvar,
}

#[derive(Default)]
struct Queued {
    renames: Vec<PathRename>,
    /// Не поместились в очередь: первые [`limits::MAX_PENDING_RENAMES`] и
    /// сколько всего.
    lost: Vec<PathRename>,
    lost_total: usize,
    closed: bool,
}

impl ExternalInbox {
    fn lock(&self) -> MutexGuard<'_, Queued> {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Забирает всё, что в очереди.
    fn take(&self) -> Queued {
        let mut queue = self.lock();
        Queued {
            renames: std::mem::take(&mut queue.renames),
            lost: std::mem::take(&mut queue.lost),
            lost_total: std::mem::take(&mut queue.lost_total),
            closed: queue.closed,
        }
    }
}

impl ExternalRenames {
    /// Поток внешних переименований хранилища `open`; события — окну `emit`.
    pub fn start(open: Weak<OpenVault>, emit: Arc<dyn Emit>) -> Self {
        let shared = Arc::new(ExternalInbox::default());
        let inbox = Arc::clone(&shared);
        let _ = std::thread::Builder::new()
            .name("rhizomind-external-renames".into())
            .spawn(move || external_loop(&inbox, &open, &*emit));
        Self { shared }
    }

    /// Пачка внешних переименований (по порядку пачки наблюдателя).
    pub fn submit(&self, renames: Vec<PathRename>) {
        if renames.is_empty() {
            return;
        }
        let mut queue = self.shared.lock();
        let room = MAX_EXTERNAL_RENAMES.saturating_sub(queue.renames.len());
        let mut renames = renames;
        let lost = renames.split_off(room.min(renames.len()));
        queue.renames.extend(renames);
        queue.lost_total += lost.len();
        let keep = limits::MAX_PENDING_RENAMES.saturating_sub(queue.lost.len());
        queue.lost.extend(lost.into_iter().take(keep));
        drop(queue);
        self.shared.wake.notify_all();
    }
}

impl Drop for ExternalRenames {
    fn drop(&mut self) {
        self.shared.lock().closed = true;
        self.shared.wake.notify_all();
    }
}

fn external_loop(inbox: &ExternalInbox, open: &Weak<OpenVault>, emit: &dyn Emit) {
    loop {
        {
            let mut queue = inbox.lock();
            while queue.renames.is_empty() && queue.lost_total == 0 && !queue.closed {
                queue = inbox
                    .wake
                    .wait(queue)
                    .unwrap_or_else(PoisonError::into_inner);
            }
            if queue.closed {
                return;
            }
        }
        let open = loop {
            let Some(open) = open.upgrade() else {
                return;
            };
            if open.index.ready_for_relink() {
                break open;
            }
            drop(open);
            let queue = inbox.lock();
            if queue.closed {
                return;
            }
            let _ = inbox.wake.wait_timeout(queue, READY_POLL);
        };
        on_external(&open, emit, inbox);
    }
}

/// Пачки внешних переименований при готовом индексе: вопрос или сразу
/// обновление — по настройке `rename_links`.
fn on_external(open: &OpenVault, emit: &dyn Emit, inbox: &ExternalInbox) {
    let _serial = open.relink.serial();
    let queued = inbox.take();
    if queued.closed {
        return;
    }
    report_lost(emit, &queued.lost, queued.lost_total);
    let mut renames = open.relink.take_chain().unwrap_or_default();
    renames.extend(queued.renames);
    if renames.len() > MAX_EXTERNAL_RENAMES {
        let excess = renames.len() - MAX_EXTERNAL_RENAMES;
        let lost: Vec<PathRename> = renames.drain(..excess).collect();
        report_lost(emit, &lost, excess);
    }
    if renames.is_empty() {
        return;
    }
    let external = external_plan(open, &renames);
    if external.plan.notes.is_empty() {
        report_conflicts(emit, &external.dropped, &renames);
        return;
    }
    // Настройка не читается — спросить: без согласия ничего не переписать.
    let mode = open
        .vault
        .read_settings()
        .map_or(RenameLinks::Ask, |settings| settings.rename_links);
    match mode {
        RenameLinks::Update => apply_external(open, emit, renames, None),
        RenameLinks::Ask => ask_external(open, emit, renames, &external.plan),
    }
}

/// План внешних переименований и что из них выпало.
struct ExternalPlan {
    plan: RelinkPlan,
    dropped: Vec<PathRename>,
}

/// План для внешних переименований `renames` по снимку списка заметок и
/// снимку нужной части индекса (замки отпускаются до расчёта плана), без
/// чтения диска.
fn external_plan(open: &OpenVault, renames: &[PathRename]) -> ExternalPlan {
    let now = open.read_notes().note_refs();
    let prepared = relink::external::prepare(&now, renames);
    // Под замком индекса — только копия записей заметок, ссылающихся на
    // переименованные имена; план — без замков.
    let index = open
        .index
        .with_index(|index| relink::external::snapshot(index, &prepared));
    let (plan, _, dropped) = prepared.finish(&index);
    ExternalPlan { plan, dropped }
}

/// Вопрос `links:pending` на цепочку `renames` с планом `plan`.
fn ask_external(open: &OpenVault, emit: &dyn Emit, renames: Vec<PathRename>, plan: &RelinkPlan) {
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    let payload = LinksPendingPayload {
        token: RelinkToken(String::new()),
        reason: PendingReason::ExternalRename,
        notes: count(plan.note_count()),
        links: count(plan.link_count()),
        renames: renames
            .iter()
            .take(limits::MAX_PENDING_RENAMES)
            .cloned()
            .collect(),
        renames_total: count(renames.len()),
    };
    let Ok(token) = open.relink.open_chain(renames) else {
        return;
    };
    send(
        emit,
        event::LINKS_PENDING,
        &LinksPendingPayload { token, ..payload },
    );
}

/// Знак цепочки просрочен или погашен: план заново и свежий вопрос; если
/// переписывать уже нечего — `conflict` по всей цепочке («проверьте ссылки
/// вручную»), а не тишина.
fn reask_external(open: &OpenVault, emit: &dyn Emit, renames: Vec<PathRename>) {
    let external = external_plan(open, &renames);
    if external.plan.notes.is_empty() {
        report_conflicts(emit, &renames, &renames);
        return;
    }
    ask_external(open, emit, renames, &external.plan);
}

/// Сбой `conflict` по переименованиям `dropped` (путь «куда», Р20):
/// переименование выпало из плана, ссылки на старое имя не обновлены.
fn conflicts(dropped: &[PathRename]) -> Vec<RelinkFailure> {
    let mut failed: Vec<RelinkFailure> = Vec::new();
    for rename in dropped {
        if !failed.iter().any(|f| f.path == rename.to) {
            failed.push(RelinkFailure {
                path: rename.to.clone(),
                reason: RelinkFailureReason::Conflict,
            });
        }
    }
    failed
}

/// `links:updated` (`external_rename`) с `conflict` по `dropped`; пусто —
/// ничего.
fn report_conflicts(emit: &dyn Emit, dropped: &[PathRename], renames: &[PathRename]) {
    if dropped.is_empty() {
        return;
    }
    send_updated(
        emit,
        LinksUpdateReason::ExternalRename,
        conflicts(dropped),
        None,
        renames,
    );
}

/// Переименования, которые не поместились в предел очереди или цепочки:
/// `conflict` по первым из них, `renames_total` — сколько всего.
fn report_lost(emit: &dyn Emit, lost: &[PathRename], total: usize) {
    if total == 0 {
        return;
    }
    let shown = &lost[..lost.len().min(limits::MAX_PENDING_RENAMES)];
    let mut payload = LinksUpdatedPayload::new(
        LinksUpdateReason::ExternalRename,
        RelinkOutcome {
            updated: 0,
            failed: conflicts(shown),
            retry_token: None,
        },
        shown,
    );
    payload.renames_total = u32::try_from(total).unwrap_or(u32::MAX);
    send(emit, event::LINKS_UPDATED, &payload);
}

/// Обновление ссылок после внешних переименований `renames` (очередь
/// планов уже занята): запись ввода окна → план заново (записанный ввод
/// мог добавить ссылки) → переписывание → `links:updated`
/// (`external_rename`). Выпавшие из плана переименования — `conflict`.
///
/// «Повторить» (заметки `busy`/`io`) — знак неотвеченной цепочки: при
/// повторе план считается заново по текущему состоянию, а следующая пачка
/// присоединяет цепочку к себе.
///
/// Инвариант 4: ввод не записан (отказ или нет ответа за
/// [`FLUSH_TIMEOUT`]) — ни один файл не переписан. Отменить
/// переименование нельзя — оно уже на диске, — поэтому `links:updated` со
/// сбоем `busy` у каждой заметки плана и знаком «Повторить».
fn apply_external(
    open: &OpenVault,
    emit: &dyn Emit,
    renames: Vec<PathRename>,
    token: Option<RelinkToken>,
) {
    // Переписывать уже нечего (например, переименовали обратно) — и ввод
    // записывать незачем.
    let external = external_plan(open, &renames);
    if external.plan.notes.is_empty() {
        report_conflicts(emit, &external.dropped, &renames);
        return;
    }
    if !open.relink.flush(emit) {
        let mut failed = busy_failures(&external.plan);
        failed.extend(conflicts(&external.dropped));
        let retry_token = open.relink.open_chain(renames.clone()).ok();
        send_updated(
            emit,
            LinksUpdateReason::ExternalRename,
            failed,
            retry_token,
            &renames,
        );
        return;
    }
    let external = external_plan(open, &renames);
    if external.plan.notes.is_empty() {
        report_conflicts(emit, &external.dropped, &renames);
        return;
    }
    let report = run_plan(open, emit, &external.plan, &renames, token);
    let retry = |_: &RelinkPlan| open.relink.open_chain(renames.clone()).ok();
    publish(
        open,
        emit,
        &report,
        &renames,
        LinksUpdateReason::ExternalRename,
        &retry,
        conflicts(&external.dropped),
    );
}

/// Неотвеченный вопрос о повторах имён: пачка, на которую он задан.
#[derive(Debug)]
struct DuplicateAsk {
    token: RelinkToken,
    batch: Batch,
    /// Заметки со ссылками, которые уточнить нельзя (`conflict`).
    unfixable: Vec<VaultPath>,
    issued: Instant,
}

/// Вопрос о повторах имён окна и погашенные знаки. Новый вопрос заменяет
/// старый: старый знак гасится, пачка старого вопроса присоединяется к
/// новой — ни одно изменение состава не остаётся без ответа молча.
#[derive(Debug, Default)]
struct DuplicateAsks {
    open: Option<DuplicateAsk>,
    stale: VecDeque<RelinkToken>,
}

impl DuplicateAsks {
    fn retire(&mut self, token: RelinkToken) {
        self.stale.push_back(token);
        while self.stale.len() > STALE_EXTERNAL_TOKENS {
            self.stale.pop_front();
        }
    }
}

/// Что стоит за знаком, предъявленным в `relink_answer`, среди вопросов о
/// повторах имён.
enum DuplicateAnswer {
    /// Знак открытого вопроса (вопрос взят).
    Open {
        batch: Batch,
        expired: bool,
        unfixable: Vec<VaultPath>,
    },
    /// Погашенный знак.
    Stale,
    /// Знак вопроса о повторах, предъявленный чужим окном (погашен).
    Foreign,
    /// Не знак вопроса о повторах.
    Unknown,
}

/// Пачка изменений состава заметок (задача 0.2-6.2) и её затишье. Пополняет
/// поток наблюдателя (`VaultEvents`) под замком списка заметок
/// ([`DuplicateShared::observing`]); закрывает поток [`DuplicateWatch`].
#[derive(Debug, Default)]
pub struct DuplicateShared {
    state: Mutex<DuplicateState>,
    wake: Condvar,
    /// Шов тестов: вызывается в [`DuplicateShared::settled`] между взятием
    /// путей без ключей и возвратом ключей.
    #[cfg(test)]
    between: Mutex<Option<BetweenHook>>,
}

/// Шов тестов [`DuplicateShared::settled`].
#[cfg(test)]
pub struct BetweenHook(pub Box<dyn FnOnce() + Send>);

#[cfg(test)]
impl std::fmt::Debug for BetweenHook {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BetweenHook")
    }
}

#[derive(Debug)]
struct DuplicateState {
    batch: Batch,
    /// Когда пачка наблюдателя с изменением состава применена (список и
    /// индекс); от этого момента отсчитывается затишье.
    last: Option<Instant>,
    /// Изменение состава учтено, индекс по нему ещё обновляется.
    pending: bool,
    /// Пути без ключей взяты из пачки и считаются вне замка
    /// ([`DuplicateShared::settled`]): пачку не забирать, пока ключи не
    /// вернулись, иначе новые заметки уйдут в следующую пачку без отметки
    /// об изменении состава.
    keying: bool,
    /// Сколько ответов пользователя вошли в ожидание ключей.
    #[cfg(test)]
    answer_waits: usize,
    quiet: Duration,
}

impl Default for DuplicateState {
    fn default() -> Self {
        Self {
            batch: Batch::default(),
            last: None,
            pending: false,
            keying: false,
            #[cfg(test)]
            answer_waits: 0,
            quiet: duplicates::QUIET,
        }
    }
}

impl DuplicateState {
    /// Сколько ещё ждать затишья; `None` — ждать нечего (пачка пуста или
    /// индекс по ней ещё обновляется).
    fn remaining(&self, now: Instant) -> Option<Duration> {
        if !self.batch.is_touched() || self.pending {
            return None;
        }
        let last = self.last?;
        Some((last + self.quiet).saturating_duration_since(now))
    }
}

/// Пачка наблюдателя, которая сейчас применяется к списку заметок: замок
/// пачки держится, пока держится замок списка (порядок замков «список
/// заметок → пачка»).
pub struct Observing<'a> {
    state: MutexGuard<'a, DuplicateState>,
}

impl Observing<'_> {
    /// Изменение дерева `change`; `list` — список заметок до него.
    pub fn change(&mut self, list: &NoteList, change: &TreeChange) {
        if self
            .state
            .batch
            .observe(change, &|path| list.notes_under(path))
        {
            self.state.pending = true;
        }
    }

    /// Полная сверка: список заметок был `old`, стал `new`.
    pub fn rescan(&mut self, old: &[VaultPath], new: &[VaultPath]) {
        if self.state.batch.rescan(old, new) {
            self.state.pending = true;
        }
    }
}

/// Пути заметок списка.
pub fn note_paths(notes: &[NoteRef]) -> Vec<VaultPath> {
    notes.iter().map(|note| note.path.clone()).collect()
}

impl DuplicateShared {
    fn lock(&self) -> MutexGuard<'_, DuplicateState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Начало пачки наблюдателя (вызывающий держит замок списка заметок).
    pub fn observing(&self) -> Observing<'_> {
        Observing { state: self.lock() }
    }

    /// Пачка наблюдателя применена к списку и индексу: затишье — с этого
    /// момента.
    pub fn settled(&self) {
        // Ключи появившихся и ушедших заметок — вне замков. Поток повторов
        // пачку не возьмёт (она ещё `pending`), а ответ «Уточнить» ждёт
        // возврата ключей (`keying`).
        let unkeyed = {
            let mut state = self.lock();
            let unkeyed = state.batch.take_unkeyed();
            state.keying = !unkeyed.is_empty();
            unkeyed
        };
        // Паника при подсчёте не оставляет `keying` поднятым (иначе ответ
        // «Уточнить» ждал бы под замками списка и очереди): пути
        // возвращаются в пачку без ключей.
        let keyed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            #[cfg(test)]
            if let Some(hook) = self
                .between
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take()
            {
                (hook.0)();
            }
            (!unkeyed.is_empty()).then(|| unkeyed.keyed())
        }));
        let mut state = self.lock();
        let returned = state.keying;
        match keyed {
            Ok(Some(keyed)) => state.batch.put_keyed(keyed),
            Ok(None) => {}
            Err(_) => state.batch.put_unkeyed(unkeyed),
        }
        state.keying = false;
        let due = std::mem::take(&mut state.pending);
        if due {
            state.last = Some(Instant::now());
        }
        drop(state);
        if due || returned {
            self.wake.notify_all();
        }
    }

    /// Шов тестов: `hook` выполнится в следующем [`Self::settled`] между
    /// взятием путей без ключей и возвратом ключей.
    #[cfg(test)]
    pub fn set_between(&self, hook: BetweenHook) {
        *self.between.lock().unwrap_or_else(PoisonError::into_inner) = Some(hook);
    }

    /// Флаг и число входов ответа в ожидание под тем же замком, что в `take`.
    #[cfg(test)]
    pub fn keying_and_answer_waits(&self) -> (bool, usize) {
        let state = self.lock();
        (state.keying, state.answer_waits)
    }

    /// Момент применения последней пачки, от которого идёт отсчёт затишья.
    #[cfg(test)]
    pub fn last_settled(&self) -> Option<Instant> {
        self.lock().last
    }

    /// Ждёт затишья пачки. `false` — поток закрыт.
    fn wait_due(&self, closed: &AtomicBool) -> bool {
        let mut state = self.lock();
        loop {
            if closed.load(Ordering::Acquire) {
                return false;
            }
            let wait = match state.remaining(Instant::now()) {
                Some(left) if left.is_zero() => return true,
                Some(left) => left.min(DUPLICATE_POLL),
                None => DUPLICATE_POLL,
            };
            state = self
                .wake
                .wait_timeout(state, wait)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    fn sleep(&self, pause: Duration) {
        let state = self.lock();
        let _ = self.wake.wait_timeout(state, pause);
    }

    /// Забирает пачку (`due` — только если затишье прошло). Пока ключи
    /// новых заметок считаются вне замка ([`Self::settled`]), ждёт их
    /// возврата: пачка забирается целиком.
    fn take(&self, due: bool) -> Option<Batch> {
        let mut state = self.lock();
        if state.keying {
            #[cfg(test)]
            if !due {
                state.answer_waits += 1;
            }
            // Предел ожидания: по его истечении пачка забирается без ключей,
            // которые ещё считаются, — они лягут в следующую пачку с
            // отметкой об изменении состава (`Batch::put_keyed`).
            state = self
                .wake
                .wait_timeout_while(state, KEYING_WAIT, |state| state.keying)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
        if due && state.remaining(Instant::now()) != Some(Duration::ZERO) {
            return None;
        }
        state.last = None;
        Some(std::mem::take(&mut state.batch))
    }
}

/// Сколько взятие пачки ждёт возврата ключей ([`DuplicateShared::take`]).
const KEYING_WAIT: Duration = Duration::from_secs(5);

/// Как часто поток повторов имён проверяет, не закрыт ли он.
const DUPLICATE_POLL: Duration = Duration::from_millis(100);

/// Уточнение ссылок при повторе имени (задача 0.2-6.2; С2-3.6, Р11,
/// решение 111): свой поток на хранилище.
///
/// 1. Пачку пополняет поток наблюдателя — только изменения состава заметок
///    ([`relink::duplicates::Batch::observe`]), свои (создание,
///    переименование в приложении) и внешние одинаково; правка текста пачку
///    не трогает.
/// 2. Затишье [`duplicates::QUIET`] без изменений состава → поток ждёт,
///    пока индекс сверен, занимает общую очередь планов хранилища
///    ([`Relinker::serial`]), забирает пачку и присоединяет неотвеченный
///    вопрос о повторах (его знак гасится).
/// 3. План по списку заметок и снимку нужной части индекса
///    ([`relink::duplicates::prepare`]); не зависит от `rename_links`.
/// 4. До [`duplicates::MAX_IMMEDIATE`] заметок (и вопроса ещё не было) —
///    сразу: запись ввода окна, план заново, переписывание, `links:updated
///    {reason: duplicate}`; больше или вопрос уже задан —
///    `links:pending {reason: duplicate}`, ответ — `relink_answer`.
///
/// Уточнить нельзя или ввод не записан — `links:updated` со сбоем
/// (`conflict`, `busy` со знаком «Повторить»), не тишина.
pub struct DuplicateWatch {
    shared: Arc<DuplicateShared>,
    closed: Arc<AtomicBool>,
}

impl DuplicateWatch {
    /// Поток повторов имён хранилища `open`; события — окну `emit`.
    pub fn start(open: Weak<OpenVault>, emit: Arc<dyn Emit>) -> Self {
        let shared = open
            .upgrade()
            .map(|open| Arc::clone(&open.relink.duplicates))
            .unwrap_or_default();
        let closed = Arc::new(AtomicBool::new(false));
        let (thread_shared, thread_closed) = (Arc::clone(&shared), Arc::clone(&closed));
        let _ = std::thread::Builder::new()
            .name("rhizomind-duplicates".into())
            .spawn(move || duplicate_loop(&thread_shared, &thread_closed, &open, &*emit));
        Self { shared, closed }
    }
}

impl Drop for DuplicateWatch {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
        self.shared.wake.notify_all();
    }
}

fn duplicate_loop(
    shared: &DuplicateShared,
    closed: &AtomicBool,
    open: &Weak<OpenVault>,
    emit: &dyn Emit,
) {
    loop {
        if !shared.wait_due(closed) {
            return;
        }
        let Some(open) = open.upgrade() else {
            return;
        };
        if !open.index.ready_for_relink() {
            drop(open);
            shared.sleep(READY_POLL);
            continue;
        }
        on_duplicates(&open, emit);
    }
}

/// Пачка (`due` — только после затишья) и список заметок сейчас — под
/// замком списка заметок, чтобы пачка и список совпадали.
fn take_batch(open: &OpenVault, due: bool) -> Option<(Batch, Vec<NoteRef>)> {
    let list = open.read_notes();
    let batch = open.relink.duplicates.take(due)?;
    Some((batch, list.note_refs()))
}

/// План пачки `batch` (поверх неотвеченной `older`) по списку `now`.
fn duplicate_plan(
    open: &OpenVault,
    older: Option<Batch>,
    batch: Batch,
    now: Vec<NoteRef>,
) -> (Batch, Prepared, Found) {
    let mut batch = match older {
        Some(older) => duplicates::compose(older, batch),
        None => batch,
    };
    let prepared = duplicates::prepare(&mut batch, now);
    let found = refind(open, &prepared);
    (batch, prepared, found)
}

/// План по свежему индексу: под замком индекса — только копия записей
/// заметок со ссылками на имена пачки, план — без замков.
fn refind(open: &OpenVault, prepared: &Prepared) -> Found {
    if prepared.is_empty() {
        return Found::default();
    }
    let index = open
        .index
        .with_index(|index| duplicates::snapshot(index, prepared));
    prepared.finish(&index)
}

/// Пачка после затишья: сразу, вопрос или ничего.
fn on_duplicates(open: &OpenVault, emit: &dyn Emit) {
    let _serial = open.relink.serial();
    let Some((batch, now)) = take_batch(open, true) else {
        return;
    };
    let older = open.relink.take_duplicate_ask();
    let asked = older.is_some();
    let (batch, prepared, found) = duplicate_plan(open, older, batch, now);
    if found.plan.notes.is_empty() {
        report_unfixable(emit, &found.unfixable);
        return;
    }
    if !asked && found.plan.note_count() <= duplicates::MAX_IMMEDIATE {
        settle_duplicates(open, emit, batch, &prepared, None);
    } else {
        ask_duplicates(open, emit, batch, &found);
    }
}

/// «Уточнить» (очередь планов уже занята): пачка вопроса вместе со всем,
/// что пришло после, — план заново по текущему состоянию.
fn apply_duplicates(open: &OpenVault, emit: &dyn Emit, older: Batch, token: RelinkToken) {
    let Some((batch, now)) = take_batch(open, false) else {
        return;
    };
    let (batch, prepared, found) = duplicate_plan(open, Some(older), batch, now);
    if found.plan.notes.is_empty() {
        report_unfixable(emit, &found.unfixable);
        return;
    }
    settle_duplicates(open, emit, batch, &prepared, Some(token));
}

/// Знак вопроса просрочен или погашен: план заново и свежий вопрос.
fn reask_duplicates(open: &OpenVault, emit: &dyn Emit, older: Batch) {
    let Some((batch, now)) = take_batch(open, false) else {
        return;
    };
    let (batch, _, found) = duplicate_plan(open, Some(older), batch, now);
    if found.plan.notes.is_empty() {
        report_unfixable(emit, &found.unfixable);
        return;
    }
    ask_duplicates(open, emit, batch, &found);
}

/// Вопрос `links:pending {reason: duplicate}` на пачку `batch` с планом
/// `found`.
fn ask_duplicates(open: &OpenVault, emit: &dyn Emit, batch: Batch, found: &Found) {
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    let plan = &found.plan;
    let Ok(token) = open
        .relink
        .open_duplicate_ask(batch, found.unfixable.clone())
    else {
        return;
    };
    send(
        emit,
        event::LINKS_PENDING,
        &LinksPendingPayload {
            token,
            reason: PendingReason::Duplicate,
            notes: count(plan.note_count()),
            links: count(plan.link_count()),
            renames: Vec::new(),
            renames_total: 0,
        },
    );
}

/// Уточнение (очередь планов уже занята): запись ввода окна → план заново
/// по свежему индексу (записанный ввод мог добавить ссылки) →
/// переписывание → `links:updated {reason: duplicate}`. Ввод не записан
/// (инвариант 4) — ни один файл не переписан, `busy` у каждой заметки плана
/// и знак «Повторить». Без ответа пользователя (`token` нет) пересчитанный
/// план больше [`duplicates::MAX_IMMEDIATE`] заметок (ввод добавил ссылки)
/// не выполняется — вопрос (решение 111).
fn settle_duplicates(
    open: &OpenVault,
    emit: &dyn Emit,
    batch: Batch,
    prepared: &Prepared,
    token: Option<RelinkToken>,
) {
    let flushed = open.relink.flush(emit);
    let found = refind(open, prepared);
    if found.plan.notes.is_empty() {
        report_unfixable(emit, &found.unfixable);
        return;
    }
    if token.is_none() && found.plan.note_count() > duplicates::MAX_IMMEDIATE {
        ask_duplicates(open, emit, batch, &found);
        return;
    }
    if !flushed {
        let mut failed = busy_failures(&found.plan);
        failed.extend(unfixable_failures(&found.unfixable));
        let retry_token = open
            .relink
            .issue(Grant::Retry {
                plan: found.plan,
                renames: Vec::new(),
            })
            .ok();
        send_updated(emit, LinksUpdateReason::Duplicate, failed, retry_token, &[]);
        return;
    }
    let report = run_plan(open, emit, &found.plan, &[], token);
    if report.updated.is_empty() && report.failed.is_empty() && found.unfixable.is_empty() {
        // Всё уже уточнено (например, тем же переименованием в приложении).
        return;
    }
    let retry = |plan: &RelinkPlan| {
        open.relink
            .issue(Grant::Retry {
                plan: plan.clone(),
                renames: Vec::new(),
            })
            .ok()
    };
    publish(
        open,
        emit,
        &report,
        &[],
        LinksUpdateReason::Duplicate,
        &retry,
        unfixable_failures(&found.unfixable),
    );
}

/// Ссылки, которые уточнить нельзя, — `conflict` по заметке, где они
/// стоят (без повтора: повтор не поможет).
fn unfixable_failures(unfixable: &[VaultPath]) -> Vec<RelinkFailure> {
    unfixable
        .iter()
        .map(|path| RelinkFailure {
            path: path.clone(),
            reason: RelinkFailureReason::Conflict,
        })
        .collect()
}

/// `links:updated {reason: duplicate}` с `conflict` по `unfixable`; пусто —
/// ничего.
fn report_unfixable(emit: &dyn Emit, unfixable: &[VaultPath]) {
    if unfixable.is_empty() {
        return;
    }
    send_updated(
        emit,
        LinksUpdateReason::Duplicate,
        unfixable_failures(unfixable),
        None,
        &[],
    );
}

/// Доделка обновления ссылок, прерванного при прошлом запуске (0.2-4.5,
/// [`relink::resume_on_open`]). Вызывается потоком индекса **после сверки
/// индекса** и до признака `reconciled` — то есть до любого другого плана.
/// Журнала нет — ничего не делает. Итог — `links:updated` с `reason:
/// resumed`, `note:changed` по переписанным заметкам, индекс их перечитывает.
pub fn resume_after_reconcile(open: &OpenVault, emit: &dyn Emit) {
    let _serial = open.relink.serial();
    if !relink::journal_pending(&open.vault) {
        return;
    }
    let notes = current_links(open);
    let mut progress = ProgressEvents::new(emit, None);
    let Some(report) = relink::resume_on_open(&open.vault, &notes, &mut |done, total| {
        progress.on(done, total, Instant::now())
    }) else {
        return;
    };
    if report.updated.is_empty() && report.failed.is_empty() && report.unmatched.is_empty() {
        return;
    }
    let retry = |plan: &RelinkPlan| {
        open.relink
            .issue(Grant::Retry {
                plan: plan.clone(),
                renames: Vec::new(),
            })
            .ok()
    };
    publish(
        open,
        emit,
        &report,
        &[],
        LinksUpdateReason::Resumed,
        &retry,
        Vec::new(),
    );
}

/// Отправитель событий окну вызова.
fn emitter<R: Runtime>(window: &Window<R>) -> WindowEmitter<R> {
    WindowEmitter::new(window.app_handle().clone(), window.label())
}

/// Сколько заметок и ссылок перепишет переименование или перемещение, и
/// знак плана. Пока индекс строится или ещё не сверен с диском —
/// `index_building`: интерфейс показывает окно «Подождите, индекс
/// строится…» в любом режиме настройки (решение 114) и спрашивает снова
/// по `index:status` (после сверки оно приходит ещё раз).
#[tauri::command]
pub async fn relink_preview<R: Runtime>(
    window: Window<R>,
    core: State<'_, Core>,
    request: RelinkPreviewRequest,
) -> CoreResult<IndexReply<RelinkPreview>> {
    check_preview(&request)?;
    let open = core.require_vault(window.label())?;
    blocking(move || {
        if !open.index.ready_for_relink() {
            let status = open.index.status();
            return Ok(IndexReply::IndexBuilding(IndexProgress {
                done: status.done,
                total: status.total,
            }));
        }
        let rename = request.rename();
        let plan = plan_for(&open, &rename);
        let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
        let token = open.relink.issue(Grant::Preview(rename))?;
        Ok(IndexReply::Ready(RelinkPreview {
            notes: count(plan.note_count()),
            links: count(plan.link_count()),
            token,
        }))
    })
    .await
}

/// `relink_answer` в потоке для блокирующих действий: знак окна `window`
/// → «Не обновлять» (ничего) или очередь планов, запись ввода и
/// переписывание. Знак предпросмотра — `invalid_argument`: он только для
/// `entry_rename`/`entry_move`.
///
/// Знаки внешних переименований (вопрос и «Повторить»): просроченный или
/// погашенный знак (цепочку присоединила следующая пачка, знак предъявило
/// чужое окно) не теряет цепочку — ядро заново считает план и задаёт
/// свежий вопрос; погашенный знак, когда цепочка уже без вопросов, —
/// ничего не делает.
pub fn relink_answer_blocking(
    open: &OpenVault,
    emit: &dyn Emit,
    window: &str,
    request: RelinkAnswerRequest,
) -> CoreResult<()> {
    limits::token(&request.token, "token")?;
    let serial = open.relink.serial();
    match open.relink.answer_duplicate(window, &request.token) {
        DuplicateAnswer::Open {
            batch,
            expired,
            unfixable,
        } => {
            if !request.apply {
                // «Не трогать»: ничего не переписано, но неуточняемые ссылки
                // — не тишина (Р20, `conflict`).
                report_unfixable(emit, &unfixable);
            } else if expired {
                reask_duplicates(open, emit, batch);
            } else {
                apply_duplicates(open, emit, batch, request.token.clone());
            }
            return Ok(());
        }
        DuplicateAnswer::Stale => {
            if request.apply
                && let Some(batch) = open.relink.take_duplicate_ask()
            {
                reask_duplicates(open, emit, batch);
            }
            return Ok(());
        }
        DuplicateAnswer::Foreign => return Err(CoreError::invalid_argument("token")),
        DuplicateAnswer::Unknown => {}
    }
    match open.relink.answer_external(window, &request.token) {
        ExternalAnswer::Open { renames, expired } => {
            if !request.apply {
                return Ok(());
            }
            if expired {
                reask_external(open, emit, renames);
            } else {
                apply_external(open, emit, renames, Some(request.token));
            }
            return Ok(());
        }
        ExternalAnswer::Stale => {
            if request.apply
                && let Some(renames) = open.relink.take_chain()
            {
                reask_external(open, emit, renames);
            }
            return Ok(());
        }
        ExternalAnswer::Foreign => return Err(CoreError::invalid_argument("token")),
        ExternalAnswer::Unknown => {}
    }
    drop(serial);
    let grant = open.relink.take(window, &request.token, "token")?;
    let Grant::Retry { plan, renames } = grant else {
        return Err(CoreError::invalid_argument("token"));
    };
    if !request.apply {
        return Ok(());
    }
    let _serial = open.relink.serial();
    if open.relink.flush(emit) {
        execute(
            open,
            emit,
            &plan,
            &renames,
            LinksUpdateReason::Retry,
            Some(request.token),
        );
    } else {
        not_started(open, emit, plan, &renames, LinksUpdateReason::Retry);
    }
    Ok(())
}

/// Ответ пользователя на `links:pending` или «Повторить». Итог приходит
/// событием `links:updated`. Повтор и «Обновить ссылки» после внешних
/// переименований — та же очередь и запись ввода, что у переименования;
/// план внешних переименований считается заново, ссылки снова находятся и
/// проверяются на свежем тексте.
#[tauri::command]
pub async fn relink_answer<R: Runtime>(
    window: Window<R>,
    core: State<'_, Core>,
    request: RelinkAnswerRequest,
) -> CoreResult<()> {
    limits::token(&request.token, "token")?;
    let open = core.require_vault(window.label())?;
    let emit = emitter(&window);
    let label = window.label().to_owned();
    blocking(move || relink_answer_blocking(&open, &emit, &label, request)).await
}

/// Окно записало (или не смогло записать) несохранённый ввод перед
/// переписыванием ссылок.
#[tauri::command]
pub async fn links_flush_done<R: Runtime>(
    window: Window<R>,
    core: State<'_, Core>,
    request: LinksFlushDoneRequest,
) -> CoreResult<()> {
    limits::token(&request.token, "token")?;
    let open = core.require_vault(window.label())?;
    if open.relink.flush_done(&request.token, request.saved) {
        Ok(())
    } else {
        Err(CoreError::invalid_argument("token"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Recorder(Mutex<Vec<(String, serde_json::Value)>>);

    impl Emit for Recorder {
        fn emit(&self, event: &str, payload: serde_json::Value) {
            self.0
                .lock()
                .expect("журнал")
                .push((event.to_owned(), payload));
        }
    }

    /// `links:progress` — не чаще 4 раз в секунду, сколько бы заметок ни
    /// прошло.
    #[test]
    fn progress_at_most_four_per_second() {
        let recorder = Recorder::default();
        let mut progress = ProgressEvents::new(&recorder, None);
        let start = Instant::now();
        for i in 0..1_000 {
            progress.on(i, 1_000, start + Duration::from_millis(i as u64));
        }
        let events = recorder.0.lock().expect("журнал");
        assert_eq!(events.len(), 4, "{events:?}");
        assert!(events.iter().all(|(name, _)| name == event::LINKS_PROGRESS));
    }

    #[test]
    fn preview_paths() {
        let path = VaultPath::from_components(["Альфа", "Встреча.md"]);
        assert_eq!(
            RelinkPreviewRequest::Rename {
                path: path.clone(),
                new_name: "Планёрка.md".into()
            }
            .rename()
            .to,
            VaultPath::from_components(["Альфа", "Планёрка.md"])
        );
        assert_eq!(
            RelinkPreviewRequest::Move {
                path,
                new_dir: VaultPath::root()
            }
            .rename()
            .to,
            VaultPath::from_components(["Встреча.md"])
        );
    }

    #[test]
    fn flush_answer_unknown_token_rejected() {
        let relinker = Relinker::default();
        assert!(!relinker.flush_done(&RelinkToken("a".repeat(32)), true));
    }

    #[test]
    fn flush_times_out_without_answer() {
        let relinker = Relinker::default();
        relinker.set_flush_timeout(Duration::from_millis(50));
        let recorder = Recorder::default();
        assert!(!relinker.flush(&recorder));
        let events = recorder.0.lock().expect("журнал");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, event::LINKS_FLUSH_REQUESTED);
        let token = RelinkToken(events[0].1["token"].as_str().expect("знак").to_owned());
        assert!(
            !relinker.flush_done(&token, true),
            "поздний ответ не принят"
        );
    }
}
