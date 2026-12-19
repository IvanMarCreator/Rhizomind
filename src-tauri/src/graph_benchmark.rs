//! Сравнение отрисовки графа. Не запускает редактор, не обрабатывает пути
//! и не регистрирует команды ядра. Метка окна не входит в права приложения.
use rhizomind_lib::{Shell, context, create_window, handle_run_event, main_window_title};

pub fn run() {
    let shell = Shell::prepare().expect("Не удалось подготовить временную папку движка");
    tauri::Builder::default()
        .manage(shell)
        .setup(|app| {
            // Обе метки независимо проверяются перед упаковкой (build-kind.ts).
            let title = format!(
                "{} — Сравнение графа — RHIZOMIND_GRAPH_BENCHMARK",
                main_window_title()
            );
            create_window(app.handle(), "graph-benchmark", &title, None)?;
            Ok(())
        })
        .build(context())
        .expect("Не удалось запустить сравнение графа")
        .run(|app, event| handle_run_event(app, &event));
}
