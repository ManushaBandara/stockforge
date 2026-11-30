use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BrowserFamily {
    Chromium,
    Firefox,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub enum DetectionSource {
    Path,
    StandardLocation,
    Registry,
    DesktopEntry,
    Snap,
    Flatpak,
    ApplicationBundle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AutomationCompatibility {
    SupportedChannel,
    CustomExecutable,
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserInfo {
    pub id: String,
    pub display_name: String,
    pub family: BrowserFamily,
    pub executable_path: Option<String>,
    pub application_path: Option<String>,
    pub detection_source: DetectionSource,
    pub installed: bool,
    pub automation_compatibility: AutomationCompatibility,
    pub compatibility_explanation: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserDiscoveryResult {
    pub browsers: Vec<BrowserInfo>,
    pub warnings: Vec<String>,
}

#[derive(Default)]
struct DiscoveryCollector {
    browsers: Vec<BrowserInfo>,
    warnings: Vec<String>,
}

impl DiscoveryCollector {
    fn add(&mut self, browser: BrowserInfo) {
        if let Some(existing) = self
            .browsers
            .iter_mut()
            .find(|existing| existing.id == browser.id)
        {
            if compatibility_rank(&browser.automation_compatibility)
                > compatibility_rank(&existing.automation_compatibility)
            {
                *existing = browser;
            }
            return;
        }
        self.browsers.push(browser);
    }

    fn warning(&mut self, message: impl Into<String>) {
        self.warnings.push(message.into());
    }

    fn finish(mut self) -> BrowserDiscoveryResult {
        self.browsers.sort_by(|left, right| left.id.cmp(&right.id));
        self.warnings.sort();
        self.warnings.dedup();
        BrowserDiscoveryResult {
            browsers: self.browsers,
            warnings: self.warnings,
        }
    }
}

fn compatibility_rank(compatibility: &AutomationCompatibility) -> u8 {
    match compatibility {
        AutomationCompatibility::Unsupported => 0,
        AutomationCompatibility::CustomExecutable => 1,
        AutomationCompatibility::SupportedChannel => 2,
    }
}

fn identify_browser(value: &str) -> Option<(&'static str, &'static str, BrowserFamily)> {
    let value = value.to_ascii_lowercase();
    if value == "brave" || value.contains("brave") {
        Some(("brave", "Brave", BrowserFamily::Chromium))
    } else if value == "edge"
        || value.contains("microsoft-edge")
        || value.contains("msedge")
        || value.contains("microsoft edge")
        || value.contains("com.microsoft.edge")
    {
        Some(("edge", "Microsoft Edge", BrowserFamily::Chromium))
    } else if value == "chrome"
        || value.contains("google-chrome")
        || value.contains("chrome.exe")
        || value.contains("google chrome")
        || value.contains("com.google.chrome")
    {
        Some(("chrome", "Google Chrome", BrowserFamily::Chromium))
    } else if value.contains("firefox") || value.contains("org.mozilla") {
        Some(("firefox", "Mozilla Firefox", BrowserFamily::Firefox))
    } else {
        None
    }
}

fn browser_info(
    id: &str,
    display_name: &str,
    family: BrowserFamily,
    candidate_path: Option<&Path>,
    application_path: Option<&Path>,
    source: DetectionSource,
    is_direct_executable: bool,
) -> BrowserInfo {
    let (automation_compatibility, compatibility_explanation) = match id {
        "chrome" if is_direct_executable => (
            AutomationCompatibility::SupportedChannel,
            "Playwright supports the installed Google Chrome channel.".to_string(),
        ),
        "edge" if is_direct_executable => (
            AutomationCompatibility::SupportedChannel,
            "Playwright supports the installed Microsoft Edge channel.".to_string(),
        ),
        "brave" if is_direct_executable => (
            AutomationCompatibility::CustomExecutable,
            "Uses a custom Chromium executable path; Playwright does not guarantee compatibility with Brave.".to_string(),
        ),
        "firefox" => (
            AutomationCompatibility::Unsupported,
            "Detected, but the current StockForge worker is Chromium-only; Playwright requires its patched Firefox build.".to_string(),
        ),
        _ => (
            AutomationCompatibility::Unsupported,
            "Only a launcher or application entry was found, not a directly compatible browser executable.".to_string(),
        ),
    };

    let executable_path = if is_direct_executable {
        candidate_path.map(|path| path.to_string_lossy().into_owned())
    } else {
        None
    };
    let application_path = application_path
        .and_then(|path| path.canonicalize().ok())
        .or_else(|| {
            (!is_direct_executable)
                .then_some(candidate_path)
                .flatten()
                .and_then(|path| path.canonicalize().ok())
        })
        .map(|path| path.to_string_lossy().into_owned());

    BrowserInfo {
        id: id.to_string(),
        display_name: display_name.to_string(),
        family,
        executable_path,
        application_path,
        detection_source: source,
        installed: true,
        automation_compatibility,
        compatibility_explanation,
    }
}

fn validate_candidate_path(path: &Path) -> std::io::Result<Option<PathBuf>> {
    let canonical = match path.canonicalize() {
        Ok(path) => path,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    let metadata = canonical.metadata()?;
    if !metadata.is_file() || !is_executable_file(&canonical, &metadata) {
        return Ok(None);
    }
    Ok(Some(canonical))
}

#[cfg(unix)]
fn is_executable_file(_path: &Path, metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(windows)]
fn is_executable_file(path: &Path, _metadata: &std::fs::Metadata) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
}

#[cfg(not(any(unix, windows)))]
fn is_executable_file(_path: &Path, metadata: &std::fs::Metadata) -> bool {
    metadata.is_file()
}

fn is_native_browser_binary(path: &Path) -> bool {
    use std::io::Read;

    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut bytes = [0; 4];
    if file.read_exact(&mut bytes).is_err() {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        bytes == *b"\x7fELF"
    }
    #[cfg(target_os = "macos")]
    {
        matches!(
            bytes,
            [0xfe, 0xed, 0xfa, 0xce]
                | [0xce, 0xfa, 0xed, 0xfe]
                | [0xfe, 0xed, 0xfa, 0xcf]
                | [0xcf, 0xfa, 0xed, 0xfe]
                | [0xca, 0xfe, 0xba, 0xbe]
                | [0xbe, 0xba, 0xfe, 0xca]
        )
    }
    #[cfg(windows)]
    {
        path.extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = bytes;
        false
    }
}

fn add_candidate(
    collector: &mut DiscoveryCollector,
    id: &str,
    path: &Path,
    source: DetectionSource,
    application_path: Option<&Path>,
) {
    match validate_candidate_path(path) {
        Ok(Some(canonical_path)) => {
            let Some((_, name, family)) = identify_browser(id) else {
                return;
            };
            let direct = is_native_browser_binary(&canonical_path)
                && !is_package_wrapper(source, path, &canonical_path);
            let application_path = application_path.or_else(|| (!direct).then_some(path));
            collector.add(browser_info(
                id,
                name,
                family,
                Some(&canonical_path),
                application_path,
                source,
                direct,
            ));
        }
        Ok(None) => {}
        Err(error) => collector.warning(format!(
            "Could not validate browser candidate '{}': {error}",
            path.display()
        )),
    }
}

fn is_package_wrapper(source: DetectionSource, candidate: &Path, resolved: &Path) -> bool {
    if matches!(source, DetectionSource::Snap | DetectionSource::Flatpak) {
        return true;
    }
    #[cfg(target_os = "linux")]
    {
        let is_wrapper_name = |path: &Path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| matches!(name, "snap" | "flatpak"))
        };
        candidate.starts_with("/snap/") || is_wrapper_name(candidate) || is_wrapper_name(resolved)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (candidate, resolved);
        false
    }
}

#[cfg(target_os = "windows")]
fn discover_platform(collector: &mut DiscoveryCollector) {
    use std::process::Command;

    let install_roots = [
        std::env::var_os("ProgramFiles").map(PathBuf::from),
        std::env::var_os("ProgramFiles(x86)").map(PathBuf::from),
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
    ];
    let candidates = [
        (
            "chrome",
            PathBuf::from("Google/Chrome/Application/chrome.exe"),
        ),
        (
            "brave",
            PathBuf::from("BraveSoftware/Brave-Browser/Application/brave.exe"),
        ),
        (
            "edge",
            PathBuf::from("Microsoft/Edge/Application/msedge.exe"),
        ),
        ("firefox", PathBuf::from("Mozilla Firefox/firefox.exe")),
        (
            "firefox",
            PathBuf::from("Programs/Mozilla Firefox/firefox.exe"),
        ),
    ];

    for root in install_roots.into_iter().flatten() {
        for (id, relative_path) in &candidates {
            add_candidate(
                collector,
                id,
                &root.join(relative_path),
                DetectionSource::StandardLocation,
                None,
            );
        }
    }

    let registry_browsers = [
        ("chrome", "chrome.exe"),
        ("brave", "brave.exe"),
        ("edge", "msedge.exe"),
        ("firefox", "firefox.exe"),
    ];
    let registry_roots = ["HKCU", "HKLM"];
    for (id, executable) in registry_browsers {
        for root in registry_roots {
            for view in ["", "\\WOW6432Node"] {
                let key = format!(
                    r"{root}\SOFTWARE{view}\Microsoft\Windows\CurrentVersion\App Paths\{executable}"
                );
                match Command::new("reg.exe")
                    .args(["query", &key, "/ve"])
                    .output()
                {
                    Ok(output) if output.status.success() => {
                        let stdout = String::from_utf8_lossy(&output.stdout);
                        let value = stdout.lines().find_map(|line| {
                            line.split_once("REG_SZ").map(|(_, value)| value.trim())
                        });
                        if let Some(value) = value {
                            add_candidate(
                                collector,
                                id,
                                Path::new(value.trim_matches('"')),
                                DetectionSource::Registry,
                                None,
                            );
                        }
                    }
                    Ok(_) => {}
                    Err(error) => collector.warning(format!(
                        "Could not query the Windows App Paths registry key '{key}': {error}"
                    )),
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn discover_platform(collector: &mut DiscoveryCollector) {
    let mut roots = vec![PathBuf::from("/Applications")];
    if let Some(home) = std::env::var_os("HOME") {
        roots.push(PathBuf::from(home).join("Applications"));
    }
    let bundles = [
        (
            "chrome",
            "Google Chrome.app",
            "Contents/MacOS/Google Chrome",
        ),
        ("brave", "Brave Browser.app", "Contents/MacOS/Brave Browser"),
        (
            "edge",
            "Microsoft Edge.app",
            "Contents/MacOS/Microsoft Edge",
        ),
        ("firefox", "Firefox.app", "Contents/MacOS/firefox"),
    ];
    for root in roots {
        for (id, bundle_name, executable_relative_path) in &bundles {
            let bundle = root.join(bundle_name);
            add_candidate(
                collector,
                id,
                &bundle.join(executable_relative_path),
                DetectionSource::ApplicationBundle,
                Some(&bundle),
            );
        }
    }
}

#[cfg(target_os = "linux")]
fn discover_platform(collector: &mut DiscoveryCollector) {
    let path_value = std::env::var_os("PATH");
    let Some(path_value) = path_value else {
        collector.warning("PATH is not set; executable-based browser discovery was skipped.");
        discover_linux_desktop_entries(collector, &[]);
        return;
    };
    let path_directories = std::env::split_paths(&path_value).collect::<Vec<_>>();
    let binaries = [
        (
            "chrome",
            ["google-chrome", "google-chrome-stable"].as_slice(),
        ),
        (
            "brave",
            ["brave-browser", "brave-browser-stable"].as_slice(),
        ),
        (
            "edge",
            ["microsoft-edge", "microsoft-edge-stable"].as_slice(),
        ),
        ("firefox", ["firefox"].as_slice()),
    ];
    for (id, names) in binaries {
        if let Some(path) = find_in_path(&path_directories, names) {
            let resolved = validate_candidate_path(&path).ok().flatten();
            let source = if path.starts_with("/snap/")
                || resolved
                    .as_deref()
                    .is_some_and(|path| path.file_name().is_some_and(|name| name == "snap"))
            {
                DetectionSource::Snap
            } else if resolved
                .as_deref()
                .is_some_and(|path| path.file_name().is_some_and(|name| name == "flatpak"))
            {
                DetectionSource::Flatpak
            } else {
                DetectionSource::Path
            };
            add_candidate(collector, id, &path, source, None);
        }
    }

    let direct_candidates = [
        ("chrome", "/opt/google/chrome/chrome"),
        ("brave", "/opt/brave.com/brave/brave"),
        ("edge", "/opt/microsoft/msedge/msedge"),
        ("firefox", "/usr/lib/firefox/firefox"),
        ("firefox", "/usr/lib/firefox-esr/firefox-esr"),
    ];
    for (id, path) in direct_candidates {
        add_candidate(
            collector,
            id,
            Path::new(path),
            DetectionSource::StandardLocation,
            None,
        );
    }
    discover_linux_desktop_entries(collector, &path_directories);
}

#[cfg(target_os = "linux")]
fn find_in_path(directories: &[PathBuf], names: &[&str]) -> Option<PathBuf> {
    let candidates = directories
        .iter()
        .flat_map(|directory| names.iter().map(move |name| directory.join(name)))
        .filter_map(|path| validate_candidate_path(&path).ok().flatten().map(|_| path))
        .collect::<Vec<_>>();
    candidates
        .iter()
        .find(|path| {
            validate_candidate_path(path)
                .ok()
                .flatten()
                .is_some_and(|resolved| {
                    is_native_browser_binary(&resolved)
                        && !is_package_wrapper(DetectionSource::Path, path, &resolved)
                })
        })
        .cloned()
        .or_else(|| candidates.into_iter().next())
}

#[cfg(target_os = "linux")]
fn discover_linux_desktop_entries(
    collector: &mut DiscoveryCollector,
    path_directories: &[PathBuf],
) {
    let mut roots = Vec::new();
    if let Some(data_home) = std::env::var_os("XDG_DATA_HOME") {
        roots.push(PathBuf::from(data_home));
    } else if let Some(home) = std::env::var_os("HOME") {
        roots.push(PathBuf::from(home).join(".local/share"));
    }
    if let Some(data_dirs) = std::env::var_os("XDG_DATA_DIRS") {
        roots.extend(std::env::split_paths(&data_dirs));
    } else {
        roots.extend([
            PathBuf::from("/usr/local/share"),
            PathBuf::from("/usr/share"),
        ]);
    }
    roots.push(PathBuf::from("/var/lib/snapd/desktop"));
    roots.sort();
    roots.dedup();

    for root in roots {
        let applications = root.join("applications");
        let entries = match std::fs::read_dir(&applications) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                collector.warning(format!(
                    "Could not inspect XDG desktop entries '{}': {error}",
                    applications.display()
                ));
                continue;
            }
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    collector.warning(format!(
                        "Could not read an entry in '{}': {error}",
                        applications.display()
                    ));
                    continue;
                }
            };
            let desktop_path = entry.path();
            if desktop_path
                .extension()
                .is_none_or(|extension| extension != "desktop")
            {
                continue;
            }
            let contents = match std::fs::read_to_string(&desktop_path) {
                Ok(contents) => contents,
                Err(error) => {
                    collector.warning(format!(
                        "Could not read desktop entry '{}': {error}",
                        desktop_path.display()
                    ));
                    continue;
                }
            };
            let desktop_path = match desktop_path.canonicalize() {
                Ok(path) => path,
                Err(error) => {
                    collector.warning(format!(
                        "Could not validate desktop entry path '{}': {error}",
                        desktop_path.display()
                    ));
                    continue;
                }
            };
            let mut name = None;
            let mut executable = None;
            let mut hidden = false;
            for line in contents.lines().map(str::trim) {
                if let Some(value) = line.strip_prefix("Name=") {
                    name = Some(value);
                } else if let Some(value) = line.strip_prefix("Exec=") {
                    executable = Some(value);
                } else if line == "Hidden=true" || line == "NoDisplay=true" {
                    hidden = true;
                }
            }
            if hidden {
                continue;
            }
            let entry_name = desktop_path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default();
            let Some((id, _, _)) = identify_browser(&format!(
                "{} {} {}",
                entry_name,
                name.unwrap_or_default(),
                executable.unwrap_or_default()
            )) else {
                continue;
            };
            let program = executable.and_then(first_desktop_exec_word);
            let resolved = program
                .as_deref()
                .and_then(|program| resolve_desktop_program(program, path_directories));
            let program_name = program
                .as_deref()
                .and_then(|program| Path::new(program).file_name())
                .and_then(|name| name.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            let source = if program_name == "flatpak" {
                DetectionSource::Flatpak
            } else if program_name == "snap"
                || desktop_path.starts_with("/var/lib/snapd/desktop")
                || program
                    .as_deref()
                    .is_some_and(|program| program.starts_with("/snap/"))
                || resolved
                    .as_ref()
                    .is_some_and(|path| path.starts_with("/snap/"))
            {
                DetectionSource::Snap
            } else {
                DetectionSource::DesktopEntry
            };
            if let Some(resolved) = resolved {
                match validate_candidate_path(&resolved) {
                    Ok(Some(resolved)) => {
                        let direct = is_native_browser_binary(&resolved);
                        collector.add(browser_info(
                            id,
                            identify_browser(id).unwrap().1,
                            identify_browser(id).unwrap().2,
                            Some(&resolved),
                            Some(&desktop_path),
                            source,
                            direct
                                && !matches!(
                                    source,
                                    DetectionSource::Snap | DetectionSource::Flatpak
                                ),
                        ));
                    }
                    Ok(None) => collector.add(browser_info(
                        id,
                        identify_browser(id).unwrap().1,
                        identify_browser(id).unwrap().2,
                        None,
                        Some(&desktop_path),
                        source,
                        false,
                    )),
                    Err(error) => collector.warning(format!(
                        "Could not validate desktop browser launcher '{}': {error}",
                        resolved.display()
                    )),
                }
            } else {
                collector.add(browser_info(
                    id,
                    identify_browser(id).unwrap().1,
                    identify_browser(id).unwrap().2,
                    None,
                    Some(&desktop_path),
                    source,
                    false,
                ));
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn first_desktop_exec_word(exec: &str) -> Option<String> {
    let mut chars = exec.trim().chars().peekable();
    let mut word = String::new();
    let mut quote = None;
    while let Some(character) = chars.next() {
        match character {
            '\\' if quote != Some('\'') => {
                if let Some(escaped) = chars.next() {
                    word.push(escaped);
                }
            }
            '\'' | '"' if quote == Some(character) => quote = None,
            '\'' | '"' if quote.is_none() => quote = Some(character),
            value if value.is_whitespace() && quote.is_none() => break,
            value => word.push(value),
        }
    }
    (!word.is_empty()).then_some(word)
}

#[cfg(target_os = "linux")]
fn resolve_desktop_program(program: &str, path_directories: &[PathBuf]) -> Option<PathBuf> {
    let path = PathBuf::from(program);
    if path.components().count() > 1 || path.is_absolute() {
        return validate_candidate_path(&path).ok().flatten();
    }
    find_in_path(path_directories, &[program])
}

pub fn discover_browsers() -> Result<BrowserDiscoveryResult, String> {
    let mut collector = DiscoveryCollector::default();
    #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
    discover_platform(&mut collector);
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    return Err(format!(
        "Browser discovery is not implemented for operating system '{}'",
        std::env::consts::OS
    ));

    Ok(collector.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn identifies_supported_browser_names() {
        assert_eq!(
            identify_browser("google-chrome-stable").unwrap().0,
            "chrome"
        );
        assert_eq!(
            identify_browser("Brave Browser.desktop").unwrap().0,
            "brave"
        );
        assert_eq!(identify_browser("msedge.exe").unwrap().0, "edge");
        assert_eq!(
            identify_browser("org.mozilla.firefox.desktop").unwrap().0,
            "firefox"
        );
    }

    #[test]
    fn validates_paths_without_accepting_directories_or_missing_files() {
        let root = std::env::temp_dir().join(format!(
            "stockforge-browser-discovery-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        let executable = root.join("browser.exe");
        fs::write(&executable, b"test executable").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        }

        assert!(validate_candidate_path(&executable).unwrap().is_some());
        assert!(validate_candidate_path(&root).unwrap().is_none());
        assert!(
            validate_candidate_path(&root.join("missing.exe"))
                .unwrap()
                .is_none()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn classifies_channel_custom_and_unsupported_compatibility() {
        let chrome = browser_info(
            "chrome",
            "Google Chrome",
            BrowserFamily::Chromium,
            None,
            None,
            DetectionSource::Path,
            true,
        );
        let edge = browser_info(
            "edge",
            "Microsoft Edge",
            BrowserFamily::Chromium,
            None,
            None,
            DetectionSource::Path,
            true,
        );
        let brave = browser_info(
            "brave",
            "Brave",
            BrowserFamily::Chromium,
            None,
            None,
            DetectionSource::Path,
            true,
        );
        let firefox = browser_info(
            "firefox",
            "Mozilla Firefox",
            BrowserFamily::Firefox,
            None,
            None,
            DetectionSource::Path,
            true,
        );

        assert_eq!(
            chrome.automation_compatibility,
            AutomationCompatibility::SupportedChannel
        );
        assert_eq!(
            edge.automation_compatibility,
            AutomationCompatibility::SupportedChannel
        );
        assert_eq!(
            brave.automation_compatibility,
            AutomationCompatibility::CustomExecutable
        );
        assert_eq!(
            firefox.automation_compatibility,
            AutomationCompatibility::Unsupported
        );
        assert!(!firefox.compatibility_explanation.is_empty());
    }

    #[test]
    fn deduplicates_browser_results_by_stable_id_and_prefers_compatible_path() {
        let mut collector = DiscoveryCollector::default();
        collector.add(browser_info(
            "chrome",
            "Google Chrome",
            BrowserFamily::Chromium,
            None,
            Some(Path::new("launcher.desktop")),
            DetectionSource::DesktopEntry,
            false,
        ));
        collector.add(browser_info(
            "chrome",
            "Google Chrome",
            BrowserFamily::Chromium,
            Some(Path::new("/opt/google/chrome/chrome")),
            None,
            DetectionSource::StandardLocation,
            true,
        ));

        assert_eq!(collector.browsers.len(), 1);
        assert_eq!(
            collector.browsers[0].automation_compatibility,
            AutomationCompatibility::SupportedChannel
        );
    }

    #[test]
    fn discovers_browsers_on_the_current_os_with_valid_unique_paths() {
        use std::collections::HashSet;

        let result = discover_browsers().expect("current OS discovery should succeed");
        let mut ids = HashSet::new();
        for browser in result.browsers {
            assert!(ids.insert(browser.id.clone()), "duplicate browser ID");
            assert!(browser.installed);
            if let Some(path) = browser.executable_path {
                assert!(validate_candidate_path(Path::new(&path)).unwrap().is_some());
            }
            if let Some(path) = browser.application_path {
                assert!(Path::new(&path).exists());
            }
        }
    }
}
