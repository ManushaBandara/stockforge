use sqlx::SqlitePool;
use uuid::Uuid;

use crate::errors::{AppError, AppResult};

pub async fn create_image_generation_jobs(
    pool: &SqlitePool,
    stock_idea_ids: Vec<String>,
) -> AppResult<Vec<String>> {
    if stock_idea_ids.is_empty() {
        return Err(AppError::InvalidInput(
            "Select at least one product.".into(),
        ));
    }

    let mut transaction = pool.begin().await?;
    let mut job_ids = Vec::new();

    for stock_idea_id in stock_idea_ids {
        let asset_id: Option<String> = sqlx::query_scalar(
            r#"
            SELECT id
            FROM assets
            WHERE stock_idea_id = ?
              AND source_type != 'manual'
              AND deleted_at IS NULL
              AND is_archived = 0
              AND status != 'published'
              AND submission_status != 'published'
            ORDER BY created_at DESC
            LIMIT 1
            "#,
        )
        .bind(&stock_idea_id)
        .fetch_optional(&mut *transaction)
        .await?;

        let asset_id = match asset_id {
            Some(id) => id,
            None => {
                return Err(AppError::InvalidInput(format!(
                    "No generated asset exists for stock idea: {stock_idea_id}"
                )));
            }
        };

        let idea_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM stock_ideas WHERE id = ?)")
                .bind(&stock_idea_id)
                .fetch_one(&mut *transaction)
                .await?;

        if !idea_exists {
            return Err(AppError::InvalidInput(
                "A selected stock idea could not be found.".into(),
            ));
        }

        let existing_job: bool = sqlx::query_scalar(
            r#"
            SELECT EXISTS(
                SELECT 1
                FROM jobs
                WHERE asset_id = ?
                  AND job_type = 'other'
                  AND json_extract(payload_json, '$.task') = 'generate_image'
                  AND status IN ('pending', 'queued', 'running', 'waiting')
            )
            "#,
        )
        .bind(&asset_id)
        .fetch_one(&mut *transaction)
        .await?;

        if existing_job {
            continue;
        }

        let job_id = Uuid::new_v4().to_string();
        let payload = serde_json::json!({
            "task": "generate_image",
            "stockIdeaId": stock_idea_id,
            "assetId": asset_id,
        });

        sqlx::query(
            r#"
            INSERT INTO jobs (
                id,
                asset_id,
                job_type,
                status,
                priority,
                payload_json,
                max_attempts,
                attempt_count,
                created_at,
                updated_at
            )
            VALUES (?, ?, 'other', 'pending', 0, ?, 3, 0,
                    datetime('now'), datetime('now'))
            "#,
        )
        .bind(&job_id)
        .bind(&asset_id)
        .bind(serde_json::to_string(&payload)?)
        .execute(&mut *transaction)
        .await?;

        job_ids.push(job_id);
    }

    transaction.commit().await?;

    Ok(job_ids)
}
