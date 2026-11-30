use crate::services::browser_discovery::BrowserDiscoveryResult;

#[tauri::command]
pub async fn discover_browsers() -> Result<BrowserDiscoveryResult, String> {
    crate::services::browser_discovery::discover_browsers()
}
