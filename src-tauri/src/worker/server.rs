use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
};

use sqlx::SqlitePool;

use crate::services::jobs;

use crate::services::metadata_studio;

#[derive(Clone)]
struct WorkerState {
    pool: SqlitePool,
    token: String,
}

pub async fn start_worker_server(
    pool: SqlitePool,
    token: String,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let state = WorkerState { pool, token };
    let app = Router::new()
        .route("/api/worker/next-job", get(get_next_job))
        .route("/api/worker/jobs/{job_id}/complete", post(complete_job))
        .route("/api/worker/jobs/{job_id}/fail", post(fail_job))
        .route(
            "/api/worker/jobs/{job_id}/image",
            post(upload_generated_image),
        )
        .layer(DefaultBodyLimit::max(100 * 1024 * 1024))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:43127").await?;

    println!("StockForge worker API listening on 127.0.0.1:43127");

    axum::serve(listener, app).await?;

    Ok(())
}

async fn get_next_job(State(state): State<WorkerState>, headers: HeaderMap) -> impl IntoResponse {
    if !is_authorized(&headers, &state.token) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "Unauthorized"
            })),
        )
            .into_response();
    }

    match jobs::get_next_image_generation_job(&state.pool).await {
        Ok(job) => (StatusCode::OK, Json(serde_json::json!(job))).into_response(),
        Err(error) => {
            eprintln!("Worker API job retrieval failed: {error}");

            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "error": "Failed to retrieve next job"
                })),
            )
                .into_response()
        }
    }
}

async fn complete_job(
    State(state): State<WorkerState>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if !is_authorized(&headers, &state.token) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "Unauthorized"})),
        )
            .into_response();
    }

    match jobs::complete_image_generation_job(&state.pool, &job_id).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({"success": true}))).into_response(),

        Err(error) => {
            eprintln!("Worker job completion failed: {error}");

            (
                StatusCode::CONFLICT,
                Json(serde_json::json!({"error": error.to_string()})),
            )
                .into_response()
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FailJobRequest {
    error_message: String,
}

async fn fail_job(
    State(state): State<WorkerState>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Json(payload): Json<FailJobRequest>,
) -> impl IntoResponse {
    if !is_authorized(&headers, &state.token) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "Unauthorized"})),
        )
            .into_response();
    }

    match jobs::fail_image_generation_job(&state.pool, &job_id, &payload.error_message).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({"success": true}))).into_response(),

        Err(error) => {
            eprintln!("Worker job failure update failed: {error}");

            (
                StatusCode::CONFLICT,
                Json(serde_json::json!({"error": error.to_string()})),
            )
                .into_response()
        }
    }
}

fn is_authorized(headers: &HeaderMap, expected_token: &str) -> bool {
    headers
        .get("x-worker-token")
        .and_then(|value| value.to_str().ok())
        == Some(expected_token)
}

async fn upload_generated_image(
    State(state): State<WorkerState>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    if !is_authorized(&headers, &state.token) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "Unauthorized"})),
        )
            .into_response();
    }

    match metadata_studio::save_generated_image(&state.pool, &job_id, &body).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({"success": true}))).into_response(),

        Err(error) => {
            eprintln!("Generated image persistence failed: {error}");

            (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": error.to_string()
                })),
            )
                .into_response()
        }
    }
}
