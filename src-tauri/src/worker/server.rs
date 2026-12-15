use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
};
use sqlx::SqlitePool;

use crate::services::jobs;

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
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:43127").await?;

    println!("StockForge worker API listening on 127.0.0.1:43127");

    axum::serve(listener, app).await?;

    Ok(())
}

async fn get_next_job(State(state): State<WorkerState>, headers: HeaderMap) -> impl IntoResponse {
    let provided_token = headers
        .get("x-worker-token")
        .and_then(|value| value.to_str().ok());

    if provided_token != Some(state.token.as_str()) {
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
