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
