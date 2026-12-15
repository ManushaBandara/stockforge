use std::path::PathBuf;
use std::process::Command;
use tauri::State;

use crate::{WorkerProcess, WorkerToken};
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

#[tauri::command]
pub async fn start_image_generation(
    state: State<'_, DbState>,
    token: State<'_, WorkerToken>,
    worker_process: State<'_, WorkerProcess>,
    stock_idea_ids: Vec<String>,
) -> Result<Vec<String>, String> {
    // Create jobs using the existing Rust service.
    let job_ids = jobs::create_image_generation_jobs(&state.pool, stock_idea_ids)
        .await
        .map_err(|error| error.to_string())?;

    // Check whether a worker is already running.
    let mut process = worker_process.0.lock().map_err(|error| error.to_string())?;

    if let Some(child) = process.as_mut() {
        match child.try_wait() {
            Ok(None) => {
                // Existing worker is still running.
                return Ok(job_ids);
            }
            Ok(Some(_)) => {
                // Previous worker has exited.
                *process = None;
            }
            Err(error) => {
                return Err(format!("Failed to check worker process: {error}"));
            }
        }
    }

    // Resolve the project root (development setup).
    let project_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .ok_or("Failed to resolve project directory")?
        .to_path_buf();

    if !project_root.join("package.json").exists() {
        return Err("Worker package.json was not found.".into());
    }

    // Start the TypeScript worker.
    let child = Command::new("cmd")
        .args(["/C", "npm", "run", "worker:image"])
        .current_dir(&project_root)
        .env("STOCKFORGE_WORKER_URL", "http://127.0.0.1:43127")
        .env("STOCKFORGE_WORKER_TOKEN", &token.0)
        .spawn()
        .map_err(|error| format!("Failed to start image worker: {error}"))?;

    *process = Some(child);

    Ok(job_ids)
}
