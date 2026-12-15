// The desktop shell's entry point. All logic is in the library; see lib.rs.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    agentbase_desktop_lib::run()
}
