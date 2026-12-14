//! E2E-only seams for the `desktop-e2e` Cargo feature.
//!
//! Compiled ONLY into the Desktop E2E CI build (`--features desktop-e2e`).
//! The release/NSIS builds never enable the feature, so none of this code —
//! and in particular no remote-debugging entry point — ships to users, and
//! no environment variable can enable it in a normal build (the module is
//! not even present there).
//!
//! What it does here: hand msedgedriver's WebView2 session variables to the
//! wry webview before the main window exists. Since the WebView2 runtime
//! 133 regression (MicrosoftEdge/WebView2Feedback#5415; also
//! actions/runner-images#14738), the runtime ignores the
//! `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` / `WEBVIEW2_USER_DATA_FOLDER`
//! environment variables whenever the host passes its own browser
//! arguments — and wry always does (its defaults, see wry 0.58
//! `create_environment`: `additional_browser_args.unwrap_or_else(default)`).
//! The driver's `--remote-debugging-port` therefore never reaches the
//! browser process, `DevToolsActivePort` is never written into the driver's
//! user-data folder, and session creation fails with
//! "DevToolsActivePort file doesn't exist" (observed on the Windows
//! Server 2025 GitHub runner with runtime 158; matched driver versions do
//! not help). Forwarding both variables explicitly through the builder is
//! the documented handoff (Tauri manual WebDriver setup) and restores the
//! session on current runtimes without touching release behavior.

use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::OnceLock;

/// wry's WebView2 default browser arguments (wry 0.58 `create_environment`:
/// `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`, plus
/// autoplay/proxy suffixes only when those attributes are set — this app
/// sets neither). Passing our own arguments to wry *replaces* these
/// defaults (Tauri's `additional_browser_args` docs warn about exactly
/// this), so the e2e build must repeat them and then append the driver's.
pub(crate) const WRY_DEFAULT_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// Merge msedgedriver's browser arguments behind wry's defaults.
/// `None` (unset or blank) keeps wry's own defaulting untouched.
pub(crate) fn merged_browser_args(driver_args: Option<&str>) -> Option<String> {
    let extra = driver_args?.trim();
    if extra.is_empty() {
        return None;
    }
    // The driver string is a single Chromium command-line fragment; it is
    // appended verbatim (no tokenizing/re-quoting), so arguments containing
    // spaces survive intact.
    Some(format!("{WRY_DEFAULT_BROWSER_ARGS} {extra}"))
}

/// The driver's user-data folder, if it set a non-empty one.
pub(crate) fn driver_data_directory(var: Option<OsString>) -> Option<PathBuf> {
    let var = var?;
    if var.is_empty() {
        return None;
    }
    Some(PathBuf::from(var))
}

/// Carry msedgedriver's session variables into the main window's webview
/// options. Called before the window is built — a built webview's browser
/// arguments cannot change. Outside a WebDriver session the variables are
/// unset and the window is built exactly like a release build's.
pub(crate) fn apply_webview2_driver_overrides<'a>(
    builder: tauri::WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle>,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle> {
    let driver_args = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").ok();
    let builder = match merged_browser_args(driver_args.as_deref()) {
        Some(args) => {
            note(&format!(
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS present ({} chars incl. wry defaults); forwarding to webview",
                args.len()
            ));
            builder.additional_browser_args(&args)
        }
        None => {
            note("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS absent/blank; wry defaults kept");
            builder
        }
    };
    match driver_data_directory(std::env::var_os("WEBVIEW2_USER_DATA_FOLDER")) {
        Some(dir) => {
            note("WEBVIEW2_USER_DATA_FOLDER present; forwarding as webview data_directory");
            builder.data_directory(dir)
        }
        None => {
            note("WEBVIEW2_USER_DATA_FOLDER absent/blank; default webview profile kept");
            builder
        }
    }
}

// ---- e2e startup diagnostics log -------------------------------------------
//
// The app is a GUI-subsystem exe (`windows_subsystem = "windows"`), so
// under msedgedriver its stderr reaches no console: a start-up panic before
// any window exists would leave CI with no evidence at all. When the
// harness sets FAN_E2E_APP_LOG (only ever in the e2e job), milestones and
// panics are appended there. The path is a CI artifact location; nothing
// secret is written (presence flags and lengths only, never env values
// beyond the driver-supplied temp paths).

/// Environment variable the e2e harness sets to the diagnostics log path.
pub(crate) const APP_LOG_VAR: &str = "FAN_E2E_APP_LOG";

static APP_LOG: OnceLock<PathBuf> = OnceLock::new();

/// Start the diagnostics log (if the harness asked for one) and capture
/// panics into it. No-op without the variable.
pub(crate) fn init_log() {
    let Some(path) = std::env::var_os(APP_LOG_VAR)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
    else {
        return;
    };
    if APP_LOG.set(path).is_err() {
        return; // already initialized
    }
    note(&format!("app starting (pid {})", std::process::id()));
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        note(&format!("panic: {info}"));
        default_hook(info);
    }));
}

/// Append a milestone to the diagnostics log (no-op when not initialized).
pub(crate) fn note(text: &str) {
    let Some(path) = APP_LOG.get() else {
        return;
    };
    let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) else {
        return;
    };
    let _ = writeln!(file, "desktop-e2e: {text}");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// No driver variables: the builder must keep wry's own defaulting
    /// (merged_browser_args -> None means "don't touch the builder").
    #[test]
    fn no_driver_args_keeps_wry_defaulting() {
        assert_eq!(merged_browser_args(None), None);
    }

    /// Empty/whitespace must not override the defaults either.
    #[test]
    fn blank_driver_args_keep_wry_defaulting() {
        assert_eq!(merged_browser_args(Some("")), None);
        assert_eq!(merged_browser_args(Some("   ")), None);
        assert_eq!(merged_browser_args(Some("\t ")), None);
    }

    /// Driver present: wry defaults are kept verbatim in front, then the
    /// driver's arguments appended after exactly one separating space.
    #[test]
    fn driver_args_are_appended_behind_wry_defaults() {
        assert_eq!(
            merged_browser_args(Some("--remote-debugging-port=9222")),
            Some(format!(
                "{WRY_DEFAULT_BROWSER_ARGS} --remote-debugging-port=9222"
            ))
        );
    }

    /// Multi-token driver arguments (including values containing spaces)
    /// must survive the merge byte-for-byte: no splitting, no re-quoting.
    #[test]
    fn driver_args_with_spaces_are_preserved_verbatim() {
        let extra =
            "--remote-debugging-port=9222 --user-data-dir=C:\\Users\\CI Runner\\Temp\\wv2 profile";
        let merged = merged_browser_args(Some(extra)).expect("present args merge");
        assert_eq!(merged, format!("{WRY_DEFAULT_BROWSER_ARGS} {extra}"));
        assert!(merged.starts_with(WRY_DEFAULT_BROWSER_ARGS));
        assert!(merged.ends_with(extra));
    }

    /// Surrounding whitespace on the driver value is trimmed before merging
    /// (the env var is a command-line fragment, not user input).
    #[test]
    fn driver_args_surrounding_whitespace_is_trimmed() {
        assert_eq!(
            merged_browser_args(Some("  --remote-debugging-port=0  ")),
            Some(format!(
                "{WRY_DEFAULT_BROWSER_ARGS} --remote-debugging-port=0"
            ))
        );
    }

    #[test]
    fn data_directory_uses_driver_value_verbatim() {
        assert_eq!(driver_data_directory(None), None);
        assert_eq!(driver_data_directory(Some(OsString::new())), None);
        let with_spaces = OsString::from(r"C:\Users\CI Runner\AppData\Local\Temp\wv2-e2e profile");
        assert_eq!(
            driver_data_directory(Some(with_spaces.clone())),
            Some(PathBuf::from(with_spaces))
        );
    }
}
