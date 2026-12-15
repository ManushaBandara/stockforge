use serde::Serialize;
use sqlx::{FromRow, SqlitePool};
use uuid::Uuid;

use crate::errors::{AppError, AppResult};

#[derive(Debug, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenerationJob {
    pub job_id: String,
    pub stock_idea_id: String,
    pub name: String,
    pub image_prompt: String,
    pub attempt_count: i64,
}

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
        // Verify that the stock idea exists.
        let idea_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM stock_ideas WHERE id = ?)")
                .bind(&stock_idea_id)
                .fetch_one(&mut *transaction)
                .await?;

        if !idea_exists {
            return Err(AppError::InvalidInput(format!(
                "Stock idea not found: {stock_idea_id}"
            )));
        }

        // An asset is optional. A stock idea can exist without one.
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

        // Prevent duplicate active jobs for the same stock idea.
        let existing_job: bool = sqlx::query_scalar(
            r#"
            SELECT EXISTS(
                SELECT 1
                FROM jobs
                WHERE job_type = 'other'
                  AND json_extract(payload_json, '$.task') = 'generate_image'
                  AND json_extract(payload_json, '$.stockIdeaId') = ?
                  AND status IN ('pending', 'queued', 'running', 'waiting')
            )
            "#,
        )
        .bind(&stock_idea_id)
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

pub async fn get_next_image_generation_job(
    pool: &SqlitePool,
) -> AppResult<Option<ImageGenerationJob>> {
    let mut transaction = pool.begin().await?;

    // Find the next pending image-generation job.
    let job_id: Option<String> = sqlx::query_scalar(
        r#"
        SELECT id
        FROM jobs
        WHERE job_type = 'other'
          AND json_extract(payload_json, '$.task') = 'generate_image'
          AND status = 'pending'
          AND attempt_count < max_attempts
        ORDER BY priority DESC, created_at ASC
        LIMIT 1
        "#,
    )
    .fetch_optional(&mut *transaction)
    .await?;

    let Some(job_id) = job_id else {
        transaction.commit().await?;
        return Ok(None);
    };

    // Claim the job so another worker cannot claim it.
    let result = sqlx::query(
        r#"
        UPDATE jobs
        SET status = 'running',
            attempt_count = attempt_count + 1,
            started_at = datetime('now'),
            updated_at = datetime('now')
        WHERE id = ?
          AND status = 'pending'
        "#,
    )
    .bind(&job_id)
    .execute(&mut *transaction)
    .await?;

    if result.rows_affected() == 0 {
        transaction.commit().await?;
        return Ok(None);
    }

    // Retrieve the stock idea data required by Playwright.
    let job = sqlx::query_as::<_, ImageGenerationJob>(
        r#"
    SELECT
        jobs.id AS job_id,
        stock_ideas.id AS stock_idea_id,
        stock_ideas.name AS name,
        stock_ideas.image_prompt AS image_prompt,
        jobs.attempt_count AS attempt_count
    FROM jobs
    INNER JOIN stock_ideas
        ON stock_ideas.id = json_extract(
            jobs.payload_json,
            '$.stockIdeaId'
        )
    WHERE jobs.id = ?
    "#,
    )
    .bind(&job_id)
    .fetch_one(&mut *transaction)
    .await?;

    transaction.commit().await?;

    Ok(Some(job))
}

pub async fn complete_image_generation_job(pool: &SqlitePool, job_id: &str) -> AppResult<()> {
    let result = sqlx::query(
        r#"
        UPDATE jobs
        SET status = 'completed',
            finished_at = datetime('now'),
            updated_at = datetime('now'),
            error_code = NULL,
            error_message = NULL
        WHERE id = ?
          AND job_type = 'other'
          AND json_extract(payload_json, '$.task') = 'generate_image'
          AND status = 'running'
        "#,
    )
    .bind(job_id)
    .execute(pool)
    .await?;

    if result.rows_affected() == 0 {
        return Err(AppError::InvalidInput(format!(
            "Cannot complete job: {job_id} is not running or does not exist."
        )));
    }

    Ok(())
}

pub async fn fail_image_generation_job(
    pool: &SqlitePool,
    job_id: &str,
    error_message: &str,
) -> AppResult<()> {
    let result = sqlx::query(
        r#"
        UPDATE jobs
        SET status = 'failed',
            finished_at = datetime('now'),
            updated_at = datetime('now'),
            error_code = 'IMAGE_GENERATION_FAILED',
            error_message = ?
        WHERE id = ?
          AND job_type = 'other'
          AND json_extract(payload_json, '$.task') = 'generate_image'
          AND status = 'running'
        "#,
    )
    .bind(error_message)
    .bind(job_id)
    .execute(pool)
    .await?;

    if result.rows_affected() == 0 {
        return Err(AppError::InvalidInput(format!(
            "Cannot fail job: {job_id} is not running or does not exist."
        )));
    }

    Ok(())
}
