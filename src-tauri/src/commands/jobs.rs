use tauri::State;

use crate::{db::DbState, services::jobs};

#[tauri::command]
pub async fn create_image_generation_jobs(
    state: State<'_, DbState>,
    stock_idea_ids: Vec<String>,
) -> Result<Vec<String>, String> {
    jobs::create_image_generation_jobs(&state.pool, stock_idea_ids)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn get_next_image_generation_job(
    state: State<'_, DbState>,
) -> Result<Option<jobs::ImageGenerationJob>, String> {
    jobs::get_next_image_generation_job(&state.pool)
        .await
        .map_err(|error| error.to_string())
}
