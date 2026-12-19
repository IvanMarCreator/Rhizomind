// Выпускная сборка на Windows — без окна консоли.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(feature = "graph-benchmark")]
mod graph_benchmark;

fn main() {
    #[cfg(feature = "graph-benchmark")]
    graph_benchmark::run();
    #[cfg(not(feature = "graph-benchmark"))]
    rhizomind_lib::run();
}
