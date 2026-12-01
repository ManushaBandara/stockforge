use std::path::PathBuf;
use tauri::{AppHandle, Manager, State};

use crate::{
    db::DbState,
    models::metadata_studio::{ImageGenerationOutcome, MetadataStudioData, MetadataStudioUpdate},
    services::metadata_studio,
};

#[tauri::command]
pub async fn get_metadata_studio_data(
    state: State<'_, DbState>,
) -> Result<MetadataStudioData, String> {
    metadata_studio::get_metadata_studio_data(&state.pool)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn generate_metadata_studio_images(
    app: AppHandle,
    state: State<'_, DbState>,
    selected_ids: Vec<String>,
) -> Result<Vec<ImageGenerationOutcome>, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let worker_dir = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("browser-worker")
    } else {
        app.path()
            .resource_dir()
            .map_err(|error| error.to_string())?
            .join("browser-worker")
    };
    metadata_studio::generate_selected_images(&state.pool, &app_data_dir, &worker_dir, selected_ids)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn import_manual_image(
    state: State<'_, DbState>,
    stock_idea_id: String,
    source_path: String,
) -> Result<String, String> {
    metadata_studio::import_manual_image(&state.pool, &stock_idea_id, &source_path)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn save_metadata_studio_item(
    state: State<'_, DbState>,
    input: MetadataStudioUpdate,
) -> Result<(), String> {
    metadata_studio::save_metadata_studio_item(&state.pool, input)
        .await
        .map_err(|error| error.to_string())
}
