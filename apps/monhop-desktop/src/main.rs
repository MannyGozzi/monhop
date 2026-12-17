#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod airdrop;
mod appearance;
mod arrangement_library;
mod autoscroll;
mod autostart;
mod clipboard;
mod computers;
mod control_as_command;
mod dimming;
#[cfg(target_os = "macos")]
mod display_labels;
mod group_record;
mod island;
mod key_names;
mod launch;
mod lifecycle;
mod links;
#[cfg(target_os = "macos")]
mod location;
#[cfg(windows)]
mod log_reveal;
mod logging;
mod minimize;
mod page_turn;
mod pairing;
mod pointer_speed;
mod public_code_copy;
mod settings;
mod sharing;
mod sharing_hub;
mod sharing_preferences;
#[cfg(any(windows, target_os = "macos", test))]
mod single_instance;
mod snapshot;
mod swipe;
mod switch_preference;
#[cfg(windows)]
mod timer_resolution;
mod tray;
mod ui_smoke;
mod updates;
#[cfg(target_os = "macos")]
mod web_recovery;

use lifecycle::AppController;
use pairing::{PairingController, PairingView};
use settings::PermissionPane;
use sharing::{LayoutRequest, SharingView};
use snapshot::SetupSnapshot;
use std::sync::Arc;
use tauri::Manager;
use tauri::{WebviewUrl, WebviewWindowBuilder, webview::NewWindowResponse};

/// Held by every test that claims native input ownership or asserts on state that reads it.
#[cfg(test)]
static NATIVE_LIFECYCLE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// How often the supervisor decides between a session and a setup link. Short enough that a
/// finished worker, an ended arranging session or a display change is answered without a pause
/// the user can feel; each pass is a stat of the setup file and a few state checks, plus a display
/// read at most once per DISPLAYS_WATCH while no link reports them.
const SUPERVISOR_TICK: std::time::Duration = std::time::Duration::from_millis(250);

#[cfg(any(windows, test))]
const WEBVIEW2_DEFAULT_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

#[cfg(windows)]
struct MainThreadSta {
    _not_send_or_sync: std::marker::PhantomData<std::rc::Rc<()>>,
}

#[cfg(windows)]
impl MainThreadSta {
    fn initialize() -> windows::core::Result<Self> {
        use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};

        // SAFETY: Main retains this thread-affine token until Tauri shuts down.
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
        Ok(Self {
            _not_send_or_sync: std::marker::PhantomData,
        })
    }
}

#[cfg(windows)]
impl Drop for MainThreadSta {
    fn drop(&mut self) {
        use windows::Win32::System::Com::CoUninitialize;

        // SAFETY: This token represents one successful STA initialization on this thread.
        unsafe { CoUninitialize() };
    }
}

/// Runs `action` on the blocking pool; `failure_message` is used only if that task never joins.
async fn spawn_blocking_command<T: Send + 'static>(
    action: impl FnOnce() -> T + Send + 'static,
    failure_message: &'static str,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|_| failure_message.to_owned())
}

async fn pairing_action(
    app: tauri::AppHandle,
    action: impl FnOnce(&PairingController) -> Result<PairingView, String> + Send + 'static,
) -> Result<PairingView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.pairing_action(action),
        "The pairing action did not finish. Reload pairing before continuing.",
    )
    .await?
}

#[tauri::command]
async fn pairing_open(app: tauri::AppHandle, interface_id: String) -> Result<PairingView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.pairing_read_action(move |pairing| pairing.open(interface_id, false)),
        "The pairing action did not finish. Reload pairing before continuing.",
    )
    .await?
}
#[tauri::command]
async fn pairing_create_identity(
    app: tauri::AppHandle,
    interface_id: String,
) -> Result<PairingView, String> {
    pairing_action(app, move |controller| controller.open(interface_id, true)).await
}
/// `interface_id` is the network the window shows; pairing must be open on that same one.
#[tauri::command]
async fn pairing_show_code(
    app: tauri::AppHandle,
    interface_id: String,
) -> Result<PairingView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.pairing_show_code(&interface_id),
        "The pairing action did not finish. Reload pairing before continuing.",
    )
    .await?
}
#[tauri::command]
async fn pairing_enter_code(
    app: tauri::AppHandle,
    code: String,
    interface_id: String,
) -> Result<PairingView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.pairing_enter_code(&code, &interface_id),
        "The pairing action did not finish. Reload pairing before continuing.",
    )
    .await?
}
#[tauri::command]
fn pairing_status(controller: tauri::State<'_, Arc<PairingController>>) -> PairingView {
    controller.status()
}

/// `fingerprint`, when given, is switched on first; the links open to every computer switched on.
#[tauri::command]
async fn sharing_edit_begin(
    app: tauri::AppHandle,
    interface_id: String,
    fingerprint: Option<String>,
) -> Result<SharingView, String> {
    let started = begin_layout_edit(app, interface_id, fingerprint).await;
    if let Err(reason) = &started {
        log::warn!("arranging did not start: {reason}");
    }
    started
}

async fn begin_layout_edit(
    app: tauri::AppHandle,
    interface_id: String,
    fingerprint: Option<String>,
) -> Result<SharingView, String> {
    #[cfg(target_os = "macos")]
    on_main_thread(&app, display_labels::refresh).await?;
    #[cfg(windows)]
    monhop_platform_windows::refresh_display_names();
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.edit_begin(interface_id, fingerprint.as_deref()),
        "Arranging did not start. Try again.",
    )
    .await?
}

#[tauri::command]
async fn sharing_edit_end(
    app: tauri::AppHandle,
    switch_off: Option<String>,
) -> Result<SharingView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.edit_end(switch_off.as_deref()),
        "Arranging did not end cleanly. Try again.",
    )
    .await?
}

#[tauri::command]
async fn sharing_set_active(
    app: tauri::AppHandle,
    fingerprint: Option<String>,
    interface_id: Option<String>,
) -> Result<SharingView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.set_active(fingerprint.as_deref(), interface_id.as_deref()),
        "The choice of computer did not apply. Try again.",
    )
    .await?
}

/// Switches one computer in or out of the group; the other computers stay as they are.
#[tauri::command]
async fn sharing_set_enabled(
    app: tauri::AppHandle,
    fingerprint: String,
    enabled: bool,
    interface_id: Option<String>,
) -> Result<SharingView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.set_enabled(&fingerprint, enabled, interface_id.as_deref()),
        "The switch did not change. Try again.",
    )
    .await?
}

#[tauri::command]
async fn sharing_apply_setup(
    app: tauri::AppHandle,
    revision: String,
    layout: LayoutRequest,
) -> Result<SharingView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.apply_setup(revision, layout),
        "Applying the layout did not finish. Nothing changed.",
    )
    .await?
}

#[tauri::command]
fn sharing_touch(controller: tauri::State<'_, Arc<AppController>>) {
    controller.sharing.touch();
}

/// `direction` is "localToPeer" or "peerToLocal", seen from this computer.
#[tauri::command]
async fn sharing_set_control(
    app: tauri::AppHandle,
    fingerprint: String,
    direction: String,
    allowed: bool,
) -> Result<SharingView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.set_control(&fingerprint, &direction, allowed),
        "The switch did not change. Try again.",
    )
    .await?
}

/// The smoke check never writes here; a failure to open the log leaves the app fully usable.
fn start_logging(app: &tauri::AppHandle) {
    let Ok(dir) = app.path().app_local_data_dir() else {
        return;
    };
    match logging::init(&dir.join("logs")) {
        Ok(path) => log::info!(
            "MonHop {} ({}) on {}, protocol {}, log at {}",
            env!("CARGO_PKG_VERSION"),
            env!("MONHOP_BUILD_COMMIT"),
            window_platform(),
            monhop_protocol::PROTOCOL_VERSION,
            path.display()
        ),
        Err(error) => eprintln!("MonHop could not open its log: {error}"),
    }
}

/// Shows the active log in Notepad on Windows or selects it in Finder on macOS.
#[tauri::command]
async fn reveal_logs() -> Result<(), String> {
    let path = logging::path().ok_or("Logging is not active in this run.")?;
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSWorkspace;
        use objc2_foundation::NSString;
        let file = NSString::from_str(&path.to_string_lossy());
        let folder = NSString::from_str(
            &path
                .parent()
                .map(|parent| parent.to_string_lossy().into_owned())
                .unwrap_or_default(),
        );
        let shown = NSWorkspace::sharedWorkspace()
            .selectFile_inFileViewerRootedAtPath(Some(&file), &folder);
        if shown {
            Ok(())
        } else {
            Err(format!("Open {} in Finder.", path.display()))
        }
    }
    #[cfg(windows)]
    {
        log_reveal::reveal(path).await
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Err(format!("Open {} with your file browser.", path.display()))
    }
}

fn sharing_setup_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join(sharing_preferences::SETUP_FILE))
        .map_err(|_| "The setup folder could not be located.".to_owned())
}

fn arrangements_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    sharing_setup_path(app).map(|path| path.with_file_name(sharing::ARRANGEMENTS_FILE))
}

#[tauri::command]
async fn sharing_arrangements(
    app: tauri::AppHandle,
) -> Result<Vec<arrangement_library::ArrangementView>, String> {
    let path = arrangements_path(&app)?;
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.arrangements(&path),
        "The saved arrangements could not be read.",
    )
    .await?
}

#[tauri::command]
async fn sharing_arrangement_save(
    app: tauri::AppHandle,
    revision: String,
    name: String,
    layout: LayoutRequest,
    replace: bool,
    members: Vec<String>,
) -> Result<Vec<arrangement_library::ArrangementView>, String> {
    let path = arrangements_path(&app)?;
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.save_arrangement(&path, &revision, &name, layout, replace, &members),
        "The arrangement could not be saved.",
    )
    .await?
}

/// One paired computer's own layout history, listable while that computer is not connected.
#[tauri::command]
async fn sharing_arrangements_for(
    app: tauri::AppHandle,
    fingerprint: String,
) -> Result<Vec<arrangement_library::ArrangementView>, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.arrangements_for(&fingerprint),
        "The saved arrangements could not be read.",
    )
    .await?
}

/// `members` names the entry's computers when several entries of that name include `fingerprint`.
#[tauri::command]
async fn sharing_arrangement_forget(
    app: tauri::AppHandle,
    fingerprint: String,
    name: String,
    members: Vec<String>,
) -> Result<Vec<arrangement_library::ArrangementView>, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.forget_arrangement(&fingerprint, &name, &members),
        "The arrangement could not be forgotten.",
    )
    .await?
}

#[tauri::command]
async fn sharing_copy_last_drop(app: tauri::AppHandle) -> Result<(), String> {
    let text = app
        .state::<Arc<AppController>>()
        .sharing
        .last_drop_text()
        .ok_or("No drop to copy yet.")?;
    run_on_main_thread_for_result(
        &app,
        move || public_code_copy::write(text),
        "Could not copy the drop. Try again.",
        "Copy did not finish. Try again.",
    )
    .await?
}

#[tauri::command]
async fn sharing_save_setup(
    app: tauri::AppHandle,
    revision: String,
    layout: LayoutRequest,
) -> Result<sharing_preferences::SavedSetupView, String> {
    let path = sharing_setup_path(&app)?;
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || controller.save_setup(&path, &revision, layout),
        "The setup could not be saved.",
    )
    .await?
}

async fn computers_action(
    app: tauri::AppHandle,
    action: impl FnOnce(&AppController) -> Result<computers::ComputersView, String> + Send + 'static,
) -> Result<computers::ComputersView, String> {
    let controller = app.state::<Arc<AppController>>().inner().clone();
    spawn_blocking_command(
        move || action(&controller),
        "Your saved computers could not be loaded.",
    )
    .await?
}

#[tauri::command]
async fn computers_load(app: tauri::AppHandle) -> Result<computers::ComputersView, String> {
    computers_action(app, AppController::computers_load).await
}

#[tauri::command]
async fn computers_rename(
    app: tauri::AppHandle,
    fingerprint: String,
    name: String,
) -> Result<computers::ComputersView, String> {
    computers_action(app, move |controller| {
        controller.computers_rename(&fingerprint, &name)
    })
    .await
}

#[tauri::command]
async fn pairing_forget(
    app: tauri::AppHandle,
    fingerprint: String,
) -> Result<computers::ComputersView, String> {
    computers_action(app, move |controller| {
        controller.forget_computer(&fingerprint)
    })
    .await
}

#[tauri::command]
fn window_hide(app: tauri::AppHandle) -> Result<(), String> {
    tray::hide_main_window(&app)
}

#[tauri::command]
fn sharing_status(controller: tauri::State<'_, Arc<AppController>>) -> SharingView {
    controller.sharing.status()
}

#[tauri::command]
fn sharing_dismiss_display_notice(controller: tauri::State<'_, Arc<AppController>>) -> SharingView {
    controller.sharing.dismiss_display_notice()
}

#[tauri::command]
fn pairing_cancel(controller: tauri::State<'_, Arc<PairingController>>) -> PairingView {
    controller.cancel()
}

#[tauri::command]
async fn setup_snapshot(app: tauri::AppHandle) -> Result<SetupSnapshot, String> {
    #[cfg(target_os = "macos")]
    let authorization = on_main_thread(&app, |marker| {
        display_labels::refresh(marker)?;
        location::read(marker)
    })
    .await?;
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    #[cfg(windows)]
    monhop_platform_windows::refresh_display_names();
    let snapshot = tauri::async_runtime::spawn_blocking(snapshot::read)
        .await
        .map_err(|_| "The read-only setup check could not finish. Try Check again.".to_owned())?;
    #[cfg(target_os = "macos")]
    let snapshot = snapshot.with_wifi_authorization(authorization.as_str());
    Ok(snapshot)
}

/// Runs `action` on the main thread and returns what it sends; the schedule message covers a
/// failure to hop threads, the finish message a main thread that never replies.
async fn run_on_main_thread_for_result<T: Send + 'static>(
    app: &tauri::AppHandle,
    action: impl FnOnce() -> T + Send + 'static,
    schedule_message: &'static str,
    finish_message: &'static str,
) -> Result<T, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = sender.send(action());
    })
    .map_err(|_| schedule_message.to_owned())?;
    receiver.await.map_err(|_| finish_message.to_owned())
}

#[cfg(target_os = "macos")]
async fn on_main_thread<T: Send + 'static>(
    app: &tauri::AppHandle,
    action: impl FnOnce(objc2::MainThreadMarker) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    app.run_on_main_thread(move || {
        let result = objc2::MainThreadMarker::new()
            .ok_or_else(|| "The macOS setup action needs the app's main thread.".to_owned())
            .and_then(action);
        let _ = sender.try_send(result);
    })
    .map_err(|_| "The macOS setup action could not be scheduled. Try again.".to_owned())?;
    receiver
        .recv()
        .await
        .ok_or_else(|| "The macOS setup action ended before reporting a result.".to_owned())?
}

#[tauri::command]
async fn request_wifi_permission(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        on_main_thread(&app, location::request).await.map(|_| ())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("Wi-Fi privacy authorization is a macOS-only setup action.".into())
    }
}

#[tauri::command]
async fn request_permissions(app: tauri::AppHandle) -> Result<SetupSnapshot, String> {
    #[cfg(target_os = "macos")]
    {
        on_main_thread(&app, |_| {
            monhop_platform_macos::request_permissions().map_err(|error| error.to_string())
        })
        .await?;
        setup_snapshot(app).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("No Windows elevation is required or requested by MonHop.".into())
    }
}

#[tauri::command]
fn open_permission_settings(pane: PermissionPane) -> Result<(), String> {
    settings::open(pane)
}

fn bundled_origin(url: &tauri::Url) -> bool {
    #[cfg(target_os = "macos")]
    {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    }
    #[cfg(windows)]
    {
        url.scheme() == "http" && url.host_str() == Some("tauri.localhost")
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = url;
        false
    }
}

fn local_navigation(url: &tauri::Url) -> bool {
    bundled_origin(url)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        // Tauri simplifies index.html to tauri://localhost, whose non-HTTP URL path is empty.
        && matches!(url.path(), "" | "/" | "/index.html")
}

#[cfg(windows)]
fn constrained_webview2_environment(
    data_directory: &std::path::Path,
) -> Result<
    webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment,
    Box<dyn std::error::Error>,
> {
    use std::sync::mpsc;

    use webview2_com::{
        CoreWebView2EnvironmentOptions, CreateCoreWebView2EnvironmentCompletedHandler,
        Microsoft::Web::WebView2::Win32::{
            CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2EnvironmentOptions,
        },
    };
    use windows::{
        Win32::Foundation::{E_POINTER, E_UNEXPECTED},
        core::{Error, HSTRING, PCWSTR},
    };

    let data_directory = HSTRING::from(data_directory);
    let options = CoreWebView2EnvironmentOptions::default();
    // SAFETY: This setup has exclusive access to the local options before WebView2 receives them.
    unsafe {
        options.set_additional_browser_arguments(WEBVIEW2_DEFAULT_BROWSER_ARGS.into());
        options.set_allow_single_sign_on_using_os_primary_account(false);
        options.set_enable_tracking_prevention(true);
        options.set_are_browser_extensions_enabled(false);
        // This suppresses automatic crash upload; it does not network-isolate WebView2.
        options.set_is_custom_crash_reporting_enabled(true);
    }

    let (sender, receiver) = mpsc::channel();
    let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
        move |error_code, environment| {
            let result = (|| {
                error_code?;
                environment.ok_or_else(|| Error::from(E_POINTER))
            })();
            sender.send(result).map_err(|_| Error::from(E_UNEXPECTED))
        },
    ));

    // SAFETY: The options and callback use documented WebView2 COM types for this synchronous call.
    unsafe {
        CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            &data_directory,
            &ICoreWebView2EnvironmentOptions::from(options),
            &handler,
        )?;
    }
    Ok(webview2_com::wait_with_pump(receiver)??)
}

fn main() {
    #[cfg(target_os = "macos")]
    if launch::island_check(std::env::args_os().skip(1)) {
        island::check::run();
    }
    let launch = launch::Launch::parse(std::env::args_os().skip(1));
    let check_ui = launch == launch::Launch::CheckUi;
    let login = launch == launch::Launch::Login;
    #[cfg(any(windows, target_os = "macos"))]
    let instance = match single_instance::claim(launch) {
        single_instance::Start::Exit => std::process::exit(0),
        start => start,
    };
    #[cfg(windows)]
    let com_apartment = match MainThreadSta::initialize() {
        Ok(apartment) => apartment,
        Err(error) => {
            eprintln!("MonHop could not initialize its Windows UI thread: {error}");
            std::process::exit(1);
        }
    };

    let controller = Arc::new(AppController::default());
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(web_recovery::reload);
    let result = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .device_event_filter(tauri::DeviceEventFilter::Always)
        .manage(controller.pairing.clone())
        .manage(controller)
        .invoke_handler(tauri::generate_handler![
            setup_snapshot,
            request_permissions,
            open_permission_settings,
            request_wifi_permission,
            pairing_open,
            pairing_create_identity,
            pairing_show_code,
            pairing_enter_code,
            pairing_status,
            pairing_cancel,
            pairing_forget,
            sharing_edit_begin,
            sharing_edit_end,
            sharing_set_active,
            sharing_set_enabled,
            sharing_apply_setup,
            sharing_touch,
            sharing_set_control,
            sharing_status,
            sharing_save_setup,
            sharing_arrangements,
            sharing_arrangement_save,
            sharing_arrangements_for,
            sharing_arrangement_forget,
            sharing_dismiss_display_notice,
            sharing_copy_last_drop,
            dimming::dimming_status,
            dimming::dimming_set_enabled,
            dimming::dimming_set_level,
            dimming::dimming_preview_level,
            dimming::dimming_toggle,
            appearance::appearance_status,
            appearance::appearance_set_theme,
            clipboard::clipboard_status,
            clipboard::clipboard_set_enabled,
            autoscroll::autoscroll_status,
            autoscroll::autoscroll_set_enabled,
            swipe::swipe_status,
            swipe::swipe_set_enabled,
            control_as_command::control_as_command_status,
            control_as_command::control_as_command_set_enabled,
            control_as_command::command_as_control_status,
            control_as_command::command_as_control_set_enabled,
            pointer_speed::pointer_speed_status,
            pointer_speed::pointer_speed_set,
            window_hide,
            computers_load,
            computers_rename,
            reveal_logs,
            updates::updates_status,
            updates::updates_set_automatic,
            updates::updates_check,
            updates::updates_install,
            links::app_open_link,
            autostart::autostart_status,
            autostart::autostart_set,
            autostart::autostart_open_settings,
            island::island_status,
            island::island_set_enabled,
            island::island_set_clipboard_notices,
            airdrop::airdrop_status
        ])
        .setup(move |app| {
            if check_ui {
                ui_smoke::arm_timeout(app.handle().clone());
            } else {
                start_logging(app.handle());
            }
            if login {
                log::info!("launched at login");
            }
            #[cfg(target_os = "macos")]
            if !check_ui {
                single_instance::report(instance);
            }
            #[cfg(windows)]
            {
                match monhop_platform_windows::threads::opt_out_of_power_throttling() {
                    Ok(()) => log::info!("power throttling: off, even with the window hidden"),
                    Err(code) => log::warn!(
                        "power throttling: Windows kept it on (code {code}); a hidden window may slow the session loops"
                    ),
                }
                app.manage(timer_resolution::TimerResolution::raise());
            }
            app.state::<Arc<AppController>>()
                .use_setup_path(sharing_setup_path(app.handle())?);
            // Idle until a Share session attaches; the switch it loads decides whether it ever
            // reads the clipboard.
            let clipboard = clipboard::ClipboardHub::start(
                app.handle().clone(),
                clipboard::setting_path(app.handle()),
            );
            app.state::<Arc<AppController>>()
                .use_clipboard(Arc::clone(&clipboard));
            app.manage(clipboard);
            autostart::init(app.handle());
            #[cfg(target_os = "macos")]
            if let Some(marker) = objc2::MainThreadMarker::new() {
                display_labels::watch(marker);
            }
            app.manage(dimming::Dimming::start(app.handle(), !check_ui));
            app.manage(autoscroll::Autoscroll::start(app.handle()));
            page_turn::register(app.handle());
            app.manage(swipe::Swipe::start(app.handle()));
            app.manage(control_as_command::KeyboardSwitches::start(app.handle()));
            app.manage(pointer_speed::PointerSpeed::start(app.handle()));
            app.manage(updates::Updates::start(app.handle(), !check_ui));
            #[cfg(target_os = "macos")]
            app.manage(island::Island::start(app.handle(), !check_ui));
            let appearance = appearance::Appearance::start(app.handle());
            app.manage(appearance.clone());
            if !check_ui {
                // The active computer stays connected by itself, even with the window hidden. The
                // tick is short so a worker that just ended is replaced by the right connection
                // within it, without a callback that could run a pass under someone else's lock.
                let supervisor = app.state::<Arc<AppController>>().inner().clone();
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let mut tick = tokio::time::interval(SUPERVISOR_TICK);
                    // A pass that ran long owes no catch-up burst; the next one decides afresh.
                    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    loop {
                        tick.tick().await;
                        let controller = supervisor.clone();
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            controller.supervise_sharing();
                        })
                        .await;
                        // A newly raised display banner brings MonHop forward once.
                        if supervisor.sharing.take_window_forward() {
                            let window = handle.clone();
                            let _ = handle.run_on_main_thread(move || {
                                let _ = tray::show_main_window(&window);
                            });
                        }
                    }
                });
            }
            #[cfg(windows)]
            let webview_data_directory = app.path().app_local_data_dir()?;
            #[cfg(windows)]
            // WebView2 writes only under Tauri's per-app local-data directory.
            std::fs::create_dir_all(&webview_data_directory)?;

            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("MonHop")
                    .visible(!login)
                    .initialization_script(format!(
                        "window.__MONHOP_PLATFORM__ = {:?}; window.__MONHOP_UI_CHECK__ = {};",
                        window_platform(),
                        check_ui
                    ))
                    .inner_size(1180.0, 760.0)
                    .min_inner_size(760.0, 560.0)
                    .incognito(true)
                    .devtools(false)
                    .disable_drag_drop_handler()
                    .browser_extensions_enabled(false)
                    .general_autofill_enabled(false)
                    .on_navigation(local_navigation)
                    .on_page_load(move |window, payload| {
                        if check_ui && payload.event() == tauri::webview::PageLoadEvent::Finished {
                            ui_smoke::check(window);
                        }
                    })
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .on_download(|_, _| false)
                    .theme(appearance.theme().native())
                    .transparent(true);
            #[cfg(target_os = "macos")]
            let window = window
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .traffic_light_position(tauri::LogicalPosition::new(14.0, 27.0))
                .effects(tauri::utils::config::WindowEffectsConfig {
                    effects: vec![tauri::window::Effect::HudWindow],
                    state: Some(tauri::window::EffectState::Active),
                    radius: None,
                    color: None,
                });
            #[cfg(windows)]
            let window = window
                .decorations(false)
                .shadow(true)
                .with_environment(constrained_webview2_environment(&webview_data_directory)?)
                .effects(tauri::utils::config::WindowEffectsConfig {
                    effects: vec![tauri::window::Effect::Acrylic],
                    state: None,
                    radius: None,
                    color: None,
                });
            let window = window.build()?;
            if let Err(error) = tray::install(app) {
                if check_ui {
                    return Err(error.into());
                }
                eprintln!("MonHop tray controls are unavailable. The window remains open.");
                if login {
                    // No tray to show it from later, so a hidden login launch shows it now.
                    let _ = tray::show_main_window(app.handle());
                }
            } else if let Err(message) = minimize::hide_instead(&window) {
                log::warn!("minimize: stays a plain minimize: {message}");
            }
            #[cfg(windows)]
            if !check_ui {
                single_instance::answer_later_launches(app.handle(), instance);
            }
            Ok(())
        })
        .build(tauri::generate_context!());
    let exit_code = match result {
        Ok(app) if check_ui => {
            // The runtime discards requested exit codes; preserve the diagnostic's own verdict.
            app.run_return(on_app_event);
            ui_smoke::exit_code()
        }
        Ok(app) => {
            #[cfg(target_os = "macos")]
            let app = {
                // A login launch starts hidden, so it starts without a Dock icon.
                let mut app = app;
                app.set_activation_policy(tray::dock_policy(!login));
                app
            };
            app.run(on_app_event);
            0
        }
        Err(_) => {
            eprintln!("MonHop could not open its setup window. No sharing was enabled.");
            1
        }
    };
    #[cfg(windows)]
    drop(com_apartment);
    log::logger().flush();
    std::process::exit(exit_code);
}

fn on_app_event(handle: &tauri::AppHandle, event: tauri::RunEvent) {
    match event {
        tauri::RunEvent::WindowEvent {
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } => {
            api.prevent_close();
            if tray::is_installed(handle) {
                let _ = tray::hide_main_window(handle);
            } else {
                request_app_shutdown(handle);
            }
        }
        tauri::RunEvent::ExitRequested { api, .. } => {
            if !updates::exit_ready(handle)
                || !handle.state::<Arc<AppController>>().shutdown_ready()
            {
                api.prevent_exit();
                request_app_shutdown(handle);
            }
        }
        #[cfg(windows)]
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Resized(_),
            ..
        } => minimize::hide_if_minimized(handle, &label),
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            let _ = tray::show_main_window(handle);
        }
        tauri::RunEvent::MainEventsCleared => tray::refresh(handle),
        tauri::RunEvent::Exit => {
            #[cfg(windows)]
            single_instance::stop_answering();
            // This callback is irreversible. Installation must finish before exit is approved.
            handle.state::<Arc<AppController>>().drain_for_exit();
            // A system quit on macOS ends the process after this callback without returning.
            log::logger().flush();
        }
        _ => {}
    }
}

fn request_app_shutdown(handle: &tauri::AppHandle) {
    updates::request_quit(handle);
}

fn window_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "other"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_accepts_only_the_current_platform_bundled_entrypoint() {
        #[cfg(target_os = "macos")]
        for url in [
            "tauri://localhost",
            "tauri://localhost/",
            "tauri://localhost/index.html#permissions",
        ] {
            assert!(local_navigation(&url.parse().unwrap()), "rejected {url}");
        }
        #[cfg(windows)]
        for url in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html#permissions",
        ] {
            assert!(local_navigation(&url.parse().unwrap()), "rejected {url}");
        }
    }

    #[test]
    fn navigation_rejects_network_and_cross_platform_origins() {
        for url in [
            "https://example.com/",
            "https://tauri.localhost/",
            "https://tauri.localhost.example.com/",
            "http://127.0.0.1/",
            "file:///etc/passwd",
            "tauri://localhost/other.html",
            "tauri://localhost/?url=https://example.com",
            "http://tauri.localhost:8080/",
            "https://user@tauri.localhost/",
        ] {
            assert!(!local_navigation(&url.parse().unwrap()), "accepted {url}");
        }

        #[cfg(target_os = "macos")]
        for url in [
            "http://tauri.localhost/index.html",
            "tauri://localhost.example.com",
            "tauri://127.0.0.1",
            "tauri://localhost?",
            "tauri://localhost/%2F",
            "tauri://user@localhost/",
            "tauri://localhost:8080/",
            "tauri://localhost/?url=https://example.com",
        ] {
            assert!(!local_navigation(&url.parse().unwrap()), "accepted {url}");
        }
        #[cfg(windows)]
        for url in [
            "tauri://localhost/index.html",
            "http://user@tauri.localhost/",
            "http://tauri.localhost:8080/",
            "http://tauri.localhost/?url=https://example.com",
        ] {
            assert!(!local_navigation(&url.parse().unwrap()), "accepted {url}");
        }
    }

    #[test]
    fn config_keeps_the_webview_off_external_origins() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            config["app"]["security"]["csp"],
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
        );
        assert_eq!(config["app"]["windows"], serde_json::json!([]));
        assert_eq!(config["app"]["macOSPrivateApi"], true);
    }

    #[test]
    fn only_the_local_main_window_has_setup_pairing_and_metadata_commands() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/setup.json")).unwrap();
        assert_eq!(capability["windows"], serde_json::json!(["main"]));
        assert_eq!(capability["local"], true);
        assert!(capability.get("remote").is_none());
        assert_eq!(
            capability["permissions"],
            serde_json::json!([
                "allow-setup-snapshot",
                "allow-request-permissions",
                "allow-open-permission-settings",
                "allow-request-wifi-permission",
                "allow-pairing-open",
                "allow-pairing-create-identity",
                "allow-pairing-show-code",
                "allow-pairing-enter-code",
                "allow-pairing-status",
                "allow-pairing-cancel",
                "allow-pairing-forget",
                "allow-sharing-edit-begin",
                "allow-sharing-edit-end",
                "allow-sharing-set-active",
                "allow-sharing-set-enabled",
                "allow-sharing-apply-setup",
                "allow-sharing-touch",
                "allow-sharing-set-control",
                "allow-sharing-status",
                "allow-sharing-save-setup",
                "allow-sharing-arrangements",
                "allow-sharing-arrangement-save",
                "allow-sharing-arrangements-for",
                "allow-sharing-arrangement-forget",
                "allow-sharing-dismiss-display-notice",
                "allow-sharing-copy-last-drop",
                "allow-dimming-status",
                "allow-dimming-set-enabled",
                "allow-dimming-set-level",
                "allow-dimming-preview-level",
                "allow-dimming-toggle",
                "allow-appearance-status",
                "allow-appearance-set-theme",
                "allow-clipboard-status",
                "allow-clipboard-set-enabled",
                "allow-autoscroll-status",
                "allow-autoscroll-set-enabled",
                "allow-swipe-status",
                "allow-swipe-set-enabled",
                "allow-control-as-command-status",
                "allow-control-as-command-set-enabled",
                "allow-command-as-control-status",
                "allow-command-as-control-set-enabled",
                "allow-pointer-speed-status",
                "allow-pointer-speed-set",
                "core:window:allow-start-dragging",
                "core:window:allow-internal-toggle-maximize",
                "core:window:allow-minimize",
                "core:window:allow-toggle-maximize",
                "core:window:allow-close",
                "core:window:allow-is-maximized",
                "core:event:allow-listen",
                "core:event:allow-unlisten",
                "allow-window-hide",
                "allow-computers-load",
                "allow-computers-rename",
                "allow-reveal-logs",
                "allow-updates-status",
                "allow-updates-set-automatic",
                "allow-updates-check",
                "allow-updates-install",
                "allow-app-open-link",
                "allow-autostart-status",
                "allow-autostart-set",
                "allow-autostart-open-settings",
                "allow-island-status",
                "allow-island-set-enabled",
                "allow-island-set-clipboard-notices",
                "allow-airdrop-status"
            ])
        );
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            config["app"]["security"]["capabilities"],
            serde_json::json!(["setup"])
        );
        assert_eq!(
            config["bundle"]["windows"]["webviewInstallMode"]["type"],
            "skip"
        );
    }

    #[test]
    fn webview2_defaults_retain_wry_browser_hardening() {
        assert_eq!(
            WEBVIEW2_DEFAULT_BROWSER_ARGS,
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection"
        );
    }
}
