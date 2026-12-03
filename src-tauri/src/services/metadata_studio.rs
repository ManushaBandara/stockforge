use sqlx::{Row, SqlitePool};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use uuid::Uuid;

#[cfg(target_os = "windows")]
const BRAVE_EXECUTABLE_PATH: &str =
    r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe";
#[cfg(target_os = "windows")]
const BRAVE_USER_DATA_PATH: &str =
    r"C:\Users\GIGABYTE\AppData\Local\BraveSoftware\Brave-Browser\User Data";
const BRAVE_PROFILE_DIRECTORY: &str = "Default";

use crate::errors::{AppError, AppResult};

use crate::models::metadata_studio::{
    ImageGenerationOutcome, MetadataStudioData, MetadataStudioImage, MetadataStudioItem,
};

use crate::models::metadata_studio::MetadataStudioUpdate;

pub async fn get_metadata_studio_data(pool: &SqlitePool) -> AppResult<MetadataStudioData> {
    let rows = sqlx::query(
        r#"
        SELECT
            si.id,
            si.name,
            si.category,
            si.title,
            si.description,
            si.keywords_json,
            si.image_prompt,
            si.created_at,

            a.id AS asset_id,

            (
                SELECT af.storage_path
                FROM asset_files af
                WHERE af.asset_id = a.id
                  AND af.file_type IN ('original', 'preview')
                ORDER BY
                    CASE af.file_type
                        WHEN 'preview' THEN 0
                        ELSE 1
                    END
                LIMIT 1
            ) AS image_path,

            COALESCE(
                (
                    SELECT j.status
                    FROM jobs j
                    WHERE j.asset_id = a.id
                      AND j.job_type = 'other'
                      AND json_extract(j.payload_json, '$.task') = 'generate_image'
                    ORDER BY j.created_at DESC
                    LIMIT 1
                ),
                'not_started'
            ) AS image_generation_status,

                        (
                                SELECT json_extract(j.payload_json, '$.stage')
                                FROM jobs j
                                WHERE j.asset_id = a.id
                                    AND j.job_type = 'other'
                                    AND json_extract(j.payload_json, '$.task') = 'generate_image'
                                ORDER BY j.created_at DESC
                                LIMIT 1
                        ) AS image_generation_stage,

                        (
                                SELECT json_extract(j.result_json, '$.provider')
                                FROM jobs j
                                WHERE j.asset_id = a.id
                                    AND j.job_type = 'other'
                                    AND json_extract(j.payload_json, '$.task') = 'generate_image'
                                ORDER BY j.created_at DESC
                                LIMIT 1
                        ) AS image_generation_provider,

            COALESCE(a.is_selected, 0) AS is_selected,
            a.status AS asset_status,
            a.created_at AS asset_created_at

        FROM stock_ideas si

        LEFT JOIN assets a
            ON a.stock_idea_id = si.id
            AND a.source_type != 'manual'
            AND a.deleted_at IS NULL
            AND a.is_archived = 0
            AND a.status != 'published'
            AND a.submission_status != 'published'

        WHERE NOT EXISTS (
            SELECT 1
            FROM assets published_asset
            WHERE published_asset.stock_idea_id = si.id
              AND (
                  published_asset.status = 'published'
                  OR published_asset.submission_status = 'published'
              )
        )

        ORDER BY si.created_at DESC, a.created_at DESC
        "#,
    )
    .fetch_all(pool)
    .await?;

    let mut items: Vec<MetadataStudioItem> = Vec::new();
    let mut item_indices: HashMap<String, usize> = HashMap::new();

    for row in rows {
        let idea_id: String = row.try_get("id")?;

        let index = if let Some(index) = item_indices.get(&idea_id) {
            *index
        } else {
            let keywords_json: String = row.try_get("keywords_json")?;

            let item = MetadataStudioItem {
                id: idea_id.clone(),
                name: row.try_get("name")?,
                source: "generated".to_string(),
                category: row.try_get("category")?,
                title: row.try_get("title")?,
                description: row.try_get("description")?,
                keywords: serde_json::from_str(&keywords_json)?,
                image_prompt: row.try_get("image_prompt")?,
                images: Vec::new(),
                created_at: row.try_get("created_at")?,
            };

            let index = items.len();

            items.push(item);
            item_indices.insert(idea_id.clone(), index);

            index
        };

        let asset_id: Option<String> = row.try_get("asset_id")?;

        if let Some(asset_id) = asset_id {
            let image: MetadataStudioImage = MetadataStudioImage {
                asset_id,
                image_path: row.try_get("image_path")?,
                image_generation_status: row.try_get("image_generation_status")?,
                image_generation_stage: row.try_get("image_generation_stage")?,
                image_generation_provider: row.try_get("image_generation_provider")?,
                is_selected: row.try_get::<i64, _>("is_selected")? != 0,
                status: row.try_get("asset_status")?,
                created_at: row.try_get("asset_created_at")?,
            };

            items[index].images.push(image);
        }
    }
    let manual_rows = sqlx::query(
        r#"
    SELECT
        a.id AS asset_id,
        a.original_filename,
        a.display_name,
        a.status AS asset_status,
        a.is_selected,
        a.created_at AS asset_created_at,

        COALESCE(mr.category, b.category, 'Uncategorized') AS category,
        COALESCE(mr.title, a.display_name, a.original_filename) AS title,
        COALESCE(mr.description, '') AS description,

        COALESCE(
            (
                SELECT json_group_array(keyword)
                FROM (
                    SELECT keyword
                    FROM metadata_keywords
                    WHERE metadata_revision_id = mr.id
                    ORDER BY position
                )
            ),
            '[]'
        ) AS keywords_json,

        (
            SELECT af.storage_path
            FROM asset_files af
            WHERE af.asset_id = a.id
              AND af.file_type IN ('original', 'preview')
            ORDER BY
                CASE af.file_type
                    WHEN 'preview' THEN 0
                    ELSE 1
                END
            LIMIT 1
        ) AS image_path

    FROM assets a

    LEFT JOIN batches b
        ON b.id = a.batch_id

    LEFT JOIN metadata_revisions mr
        ON mr.asset_id = a.id
        AND mr.is_current = 1

    WHERE a.source_type = 'manual'
      AND a.deleted_at IS NULL
      AND a.is_archived = 0
      AND a.status != 'published'
      AND a.submission_status != 'published'

    ORDER BY a.created_at DESC
    "#,
    )
    .fetch_all(pool)
    .await?;

    for row in manual_rows {
        let keywords_json: String = row.try_get("keywords_json")?;

        let item = MetadataStudioItem {
            id: row.try_get("asset_id")?,
            source: "manual".to_string(),
            name: row
                .try_get::<Option<String>, _>("display_name")?
                .unwrap_or(row.try_get("original_filename")?),
            category: row.try_get("category")?,
            title: row.try_get("title")?,
            description: row.try_get("description")?,
            keywords: serde_json::from_str(&keywords_json)?,
            image_prompt: String::new(),
            images: vec![MetadataStudioImage {
                asset_id: row.try_get("asset_id")?,
                image_path: row.try_get("image_path")?,
                image_generation_status: "not_started".to_string(),
                image_generation_stage: None,
                image_generation_provider: None,
                is_selected: row.try_get::<i64, _>("is_selected")? != 0,
                status: row.try_get("asset_status")?,
                created_at: row.try_get("asset_created_at")?,
            }],
            created_at: row.try_get("asset_created_at")?,
        };

        items.push(item);
    }
    let total = items.len() as i64;

    let missing_images = items
        .iter()
        .filter(|item| !item.images.iter().any(|image| image.image_path.is_some()))
        .count() as i64;

    let images_ready = items
        .iter()
        .filter(|item| item.images.iter().any(|image| image.image_path.is_some()))
        .count() as i64;

    Ok(MetadataStudioData {
        items,
        total,
        missing_images,
        images_ready,
    })
}

pub async fn import_manual_image(
    pool: &SqlitePool,
    stock_idea_id: &str,
    source_path: &str,
) -> AppResult<String> {
    let source = Path::new(source_path);

    if !source.is_file() {
        return Err(AppError::InvalidInput(
            "The selected image file does not exist.".into(),
        ));
    }

    let extension = source
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| AppError::InvalidInput("Invalid image extension.".into()))?;

    let mime_type = match extension.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "tif" | "tiff" => "image/tiff",
        _ => {
            return Err(AppError::InvalidInput(
                "Supported formats: JPG, PNG, WebP and TIFF.".into(),
            ));
        }
    };

    let metadata = std::fs::metadata(source)?;

    if metadata.len() == 0 || metadata.len() > 100 * 1024 * 1024 {
        return Err(AppError::InvalidInput(
            "Image must be larger than 0 bytes and no larger than 100 MB.".into(),
        ));
    }

    // Verify the stock idea exists.
    let idea_exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM stock_ideas WHERE id = ?)")
            .bind(stock_idea_id)
            .fetch_one(pool)
            .await?;

    if !idea_exists {
        return Err(AppError::InvalidInput("Stock idea not found.".into()));
    }

    // Read the configured asset storage directory.
    let preferences: Option<String> =
        sqlx::query_scalar("SELECT value_json FROM app_settings WHERE key = 'app.preferences'")
            .fetch_optional(pool)
            .await?;

    let preferences = preferences.ok_or_else(|| {
        AppError::InvalidInput("Storage preferences have not been configured.".into())
    })?;

    let preferences: serde_json::Value = serde_json::from_str(&preferences)?;

    let storage_path = preferences["storagePath"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            AppError::InvalidInput("Please configure the asset storage path in Settings.".into())
        })?;

    let storage_root = PathBuf::from(storage_path);

    let asset_id = Uuid::new_v4().to_string();
    let file_id = Uuid::new_v4().to_string();

    let original_filename = source
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("image")
        .to_string();

    let destination_dir = storage_root.join("originals").join(stock_idea_id);

    std::fs::create_dir_all(&destination_dir)?;

    let destination = destination_dir.join(format!("{asset_id}.{extension}"));

    // Copy the image before committing database records.
    std::fs::copy(source, &destination)?;

    let result = async {
        let mut transaction = pool.begin().await?;

        let already_selected: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM assets
                WHERE stock_idea_id = ? AND is_selected = 1
                  AND deleted_at IS NULL AND is_archived = 0
            )",
        )
        .bind(stock_idea_id)
        .fetch_one(&mut *transaction)
        .await?;

        let is_selected = !already_selected;

        sqlx::query(
            r#"
            INSERT INTO assets (
                id,
                original_filename,
                status,
                source_type,
                created_at,
                updated_at,
                stock_idea_id,
                is_selected
            )
            VALUES (?, ?, 'imported', 'manual', datetime('now'),
                    datetime('now'), ?, ?)
            "#,
        )
        .bind(&asset_id)
        .bind(&original_filename)
        .bind(stock_idea_id)
        .bind(is_selected)
        .execute(&mut *transaction)
        .await?;

        sqlx::query(
            r#"
            INSERT INTO asset_files (
                id,
                asset_id,
                file_type,
                storage_path,
                filename,
                mime_type,
                file_size,
                created_at
            )
            VALUES (?, ?, 'original', ?, ?, ?, ?, datetime('now'))
            "#,
        )
        .bind(&file_id)
        .bind(&asset_id)
        .bind(destination.to_string_lossy().to_string())
        .bind(format!("{asset_id}.{extension}"))
        .bind(mime_type)
        .bind(metadata.len() as i64)
        .execute(&mut *transaction)
        .await?;

        transaction.commit().await?;

        Ok::<(), sqlx::Error>(())
    }
    .await;

    if let Err(error) = result {
        let _ = std::fs::remove_file(&destination);
        return Err(AppError::Database(error));
    }

    Ok(asset_id)
}

pub async fn save_metadata_studio_item(
    pool: &SqlitePool,
    input: MetadataStudioUpdate,
) -> AppResult<()> {
    let name = input.name.trim();
    let category = input.category.trim();
    let title = input.title.trim();
    let description = input.description.trim();
    let image_prompt = input.image_prompt.trim();

    if name.is_empty() {
        return Err(AppError::InvalidInput("Asset name cannot be empty.".into()));
    }

    if category.is_empty() {
        return Err(AppError::InvalidInput("Category cannot be empty.".into()));
    }

    if title.is_empty() {
        return Err(AppError::InvalidInput("Title cannot be empty.".into()));
    }

    let keywords: Vec<String> = input
        .keywords
        .into_iter()
        .map(|keyword| keyword.trim().to_string())
        .filter(|keyword| !keyword.is_empty())
        .collect();

    if keywords.len() > 50 {
        return Err(AppError::InvalidInput(
            "A maximum of 50 keywords is allowed.".into(),
        ));
    }

    let mut transaction = pool.begin().await?;

    match input.source.as_str() {
        "generated" => {
            let keywords_json = serde_json::to_string(&keywords)?;

            let result = sqlx::query(
                r#"
                UPDATE stock_ideas
                SET
                    name = ?,
                    category = ?,
                    title = ?,
                    description = ?,
                    keywords_json = ?,
                    image_prompt = ?
                WHERE id = ?
                "#,
            )
            .bind(name)
            .bind(category)
            .bind(title)
            .bind(description)
            .bind(keywords_json)
            .bind(image_prompt)
            .bind(&input.id)
            .execute(&mut *transaction)
            .await?;

            if result.rows_affected() == 0 {
                return Err(AppError::InvalidInput(
                    "Generated stock idea not found.".into(),
                ));
            }
        }

        "manual" => {
            let asset_exists: bool = sqlx::query_scalar(
                r#"
                SELECT EXISTS(
                    SELECT 1
                    FROM assets
                    WHERE id = ?
                      AND source_type = 'manual'
                      AND deleted_at IS NULL
                      AND is_archived = 0
                      AND status != 'published'
                      AND submission_status != 'published'
                )
                "#,
            )
            .bind(&input.id)
            .fetch_one(&mut *transaction)
            .await?;

            if !asset_exists {
                return Err(AppError::InvalidInput(
                    "Manual asset not found or is no longer editable.".into(),
                ));
            }

            sqlx::query(
                r#"
                UPDATE assets
                SET
                    display_name = ?,
                    updated_at = datetime('now')
                WHERE id = ?
                "#,
            )
            .bind(name)
            .bind(&input.id)
            .execute(&mut *transaction)
            .await?;

            let revision_number: i64 = sqlx::query_scalar(
                r#"
                SELECT COALESCE(MAX(revision_number), 0) + 1
                FROM metadata_revisions
                WHERE asset_id = ?
                "#,
            )
            .bind(&input.id)
            .fetch_one(&mut *transaction)
            .await?;

            // Preserve the previous revision as history.
            sqlx::query(
                r#"
                UPDATE metadata_revisions
                SET is_current = 0
                WHERE asset_id = ?
                  AND is_current = 1
                "#,
            )
            .bind(&input.id)
            .execute(&mut *transaction)
            .await?;

            let revision_id = Uuid::new_v4().to_string();

            sqlx::query(
                r#"
                INSERT INTO metadata_revisions (
                    id,
                    asset_id,
                    revision_number,
                    title,
                    description,
                    keyword_count,
                    generated_by,
                    status,
                    is_current,
                    created_at,
                    category
                )
                VALUES (?, ?, ?, ?, ?, ?, 'manual', 'review_required', 1,
                        datetime('now'), ?)
                "#,
            )
            .bind(&revision_id)
            .bind(&input.id)
            .bind(revision_number)
            .bind(title)
            .bind(description)
            .bind(keywords.len() as i64)
            .bind(category)
            .execute(&mut *transaction)
            .await?;

            for (position, keyword) in keywords.iter().enumerate() {
                sqlx::query(
                    r#"
                    INSERT INTO metadata_keywords (
                        id,
                        metadata_revision_id,
                        keyword,
                        position,
                        created_at
                    )
                    VALUES (?, ?, ?, ?, datetime('now'))
                    "#,
                )
                .bind(Uuid::new_v4().to_string())
                .bind(&revision_id)
                .bind(keyword)
                .bind(position as i64)
                .execute(&mut *transaction)
                .await?;
            }
        }

        _ => {
            return Err(AppError::InvalidInput(
                "Invalid Metadata Studio item source.".into(),
            ));
        }
    }

    transaction.commit().await?;

    Ok(())
}

pub async fn generate_selected_images(
    pool: &SqlitePool,
    app_data_dir: &Path,
    worker_dir: &Path,
    selected_ids: Vec<String>,
) -> AppResult<Vec<ImageGenerationOutcome>> {
    let preferences: Option<String> =
        sqlx::query_scalar("SELECT value_json FROM app_settings WHERE key = 'app.preferences'")
            .fetch_optional(pool)
            .await?;
    let preferences: serde_json::Value = serde_json::from_str(
        preferences
            .as_deref()
            .ok_or_else(|| AppError::InvalidInput("Settings are unavailable.".into()))?,
    )?;
    let storage_path = preferences["storagePath"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| {
            AppError::InvalidInput("Configure the asset storage path in Settings.".into())
        })?;
    let configured_browser_id = preferences["selectedBrowserId"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            AppError::InvalidInput("Select a browser in Settings before generating images.".into())
        })?;
    let browser_id = if configured_browser_id == "playwright-chromium"
        && resolve_selected_browser("brave").is_ok()
        && resolve_native_browser_profile("brave").is_ok()
    {
        sqlx::query(
            "UPDATE app_settings SET value_json = json_set(value_json, \
             '$.selectedBrowserId', 'brave') WHERE key = 'app.preferences'",
        )
        .execute(pool)
        .await?;
        "brave"
    } else {
        configured_browser_id
    };
    let executable_path = resolve_selected_browser(browser_id)?;
    let native_profile = if browser_id == "playwright-chromium" {
        None
    } else {
        Some(resolve_native_browser_profile(browser_id)?)
    };
    let retries = preferences["retryLimit"]
        .as_str()
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0)
        .min(5);
    let mut ids = Vec::new();
    for id in selected_ids {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }

    let mut outcomes = Vec::with_capacity(ids.len());
    for idea_id in ids {
        let prepared = prepare_image_job(pool, &idea_id, (retries + 1) * 2).await;
        let (asset_id, job_id, prompt) = match prepared {
            Ok(Some(job)) => job,
            Ok(None) => {
                outcomes.push(ImageGenerationOutcome {
                    id: idea_id,
                    status: "failed".into(),
                    provider: None,
                    error: Some("An image generation job is already running for this item.".into()),
                });
                continue;
            }
            Err(error) => {
                outcomes.push(ImageGenerationOutcome {
                    id: idea_id,
                    status: "failed".into(),
                    provider: None,
                    error: Some(error.to_string()),
                });
                continue;
            }
        };

        sqlx::query("UPDATE jobs SET status = 'running', started_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
            .bind(&job_id)
            .execute(pool)
            .await?;

        let temp_dir = std::env::temp_dir().join(format!("stockforge-image-{}", Uuid::new_v4()));
        let mut generated = None;
        let mut last_error = String::from("Image generation failed.");
        let mut authentication_required = false;
        for (provider, profile) in [("chatgpt", "chatgpt"), ("gemini", "gemini")] {
            for _ in 0..=retries {
                let download_dir = temp_dir.join(profile);
                let browser_profile_path = native_profile
                    .as_ref()
                    .map(|(path, _)| path.clone())
                    .unwrap_or_else(|| app_data_dir.join("browser-profiles").join(profile));
                let browser_profile_name = native_profile
                    .as_ref()
                    .map(|(_, profile_name)| profile_name.as_str());
                sqlx::query("UPDATE jobs SET status = 'running', attempt_count = attempt_count + 1, updated_at = datetime('now') WHERE id = ?")
                        .bind(&job_id)
                        .execute(pool)
                        .await?;
                match run_image_worker_async(
                    profile,
                    &prompt,
                    &download_dir,
                    &browser_profile_path,
                    executable_path.as_deref(),
                    browser_profile_name,
                    worker_dir,
                    pool,
                    &job_id,
                )
                .await
                {
                    Ok(path) => {
                        generated = Some((path, provider));
                        break;
                    }
                    Err(error) => {
                        if let Some(message) = error.strip_prefix("AUTHENTICATION_REQUIRED:") {
                            authentication_required = true;
                            last_error = message.to_string();
                            break;
                        }
                        last_error = error;
                    }
                }
            }
            if generated.is_some() || authentication_required {
                break;
            }
        }

        if let Some((source, provider)) = generated {
            sqlx::query(
                "UPDATE jobs SET status = 'waiting', updated_at = datetime('now') WHERE id = ?",
            )
            .bind(&job_id)
            .execute(pool)
            .await?;
            let file_result =
                persist_generated_image(pool, &storage_path, &asset_id, &source, &job_id, provider)
                    .await;
            let _ = std::fs::remove_dir_all(&temp_dir);
            match file_result {
                Ok(()) => {
                    outcomes.push(ImageGenerationOutcome {
                        id: idea_id,
                        status: "completed".into(),
                        provider: Some(provider.into()),
                        error: None,
                    });
                }
                Err(error) => {
                    set_image_job_failed(pool, &job_id, &error.to_string()).await?;
                    outcomes.push(ImageGenerationOutcome {
                        id: idea_id,
                        status: "failed".into(),
                        provider: None,
                        error: Some(error.to_string()),
                    });
                }
            }
        } else {
            let _ = std::fs::remove_dir_all(&temp_dir);
            set_image_job_failed(pool, &job_id, &last_error).await?;
            outcomes.push(ImageGenerationOutcome {
                id: idea_id,
                status: "failed".into(),
                provider: None,
                error: Some(last_error),
            });
        }
    }
    Ok(outcomes)
}

fn resolve_selected_browser(browser_id: &str) -> AppResult<Option<String>> {
    if browser_id == "playwright-chromium" {
        return Ok(None);
    }
    #[cfg(target_os = "windows")]
    if browser_id == "brave" {
        return Path::new(BRAVE_EXECUTABLE_PATH)
            .is_file()
            .then(|| Some(BRAVE_EXECUTABLE_PATH.to_string()))
            .ok_or_else(|| {
                AppError::InvalidInput(
                    "The configured Brave executable is unavailable.".into(),
                )
            });
    }
    if !matches!(browser_id, "chrome" | "edge" | "brave") {
        return Err(AppError::InvalidInput(
            "The selected browser is not supported.".into(),
        ));
    }
    let discovery =
        crate::services::browser_discovery::discover_browsers().map_err(AppError::InvalidInput)?;
    discovery
        .browsers
        .into_iter()
        .find(|browser| browser.id == browser_id)
        .and_then(|browser| browser.executable_path)
        .filter(|path| Path::new(path).is_file())
        .map(Some)
        .ok_or_else(|| {
            AppError::InvalidInput(
                "The selected browser is not installed or its executable is unavailable.".into(),
            )
        })
}

fn resolve_native_browser_profile(browser_id: &str) -> AppResult<(PathBuf, String)> {
    #[cfg(target_os = "windows")]
    let browser_root = {
        let local_app_data = std::env::var_os("LOCALAPPDATA").ok_or_else(|| {
            AppError::InvalidInput("Could not locate the selected browser profile.".into())
        })?;
        let base = PathBuf::from(local_app_data);
        match browser_id {
            "chrome" => base.join("Google").join("Chrome").join("User Data"),
            "edge" => base.join("Microsoft").join("Edge").join("User Data"),
            "brave" => PathBuf::from(BRAVE_USER_DATA_PATH),
            _ => {
                return Err(AppError::InvalidInput(
                    "The selected browser profile is unsupported.".into(),
                ));
            }
        }
    };

    #[cfg(target_os = "macos")]
    let browser_root = {
        let home = std::env::var_os("HOME").ok_or_else(|| {
            AppError::InvalidInput("Could not locate the selected browser profile.".into())
        })?;
        let base = PathBuf::from(home)
            .join("Library")
            .join("Application Support");
        match browser_id {
            "chrome" => base.join("Google").join("Chrome"),
            "edge" => base.join("Microsoft Edge"),
            "brave" => base.join("BraveSoftware").join("Brave-Browser"),
            _ => {
                return Err(AppError::InvalidInput(
                    "The selected browser profile is unsupported.".into(),
                ));
            }
        }
    };

    #[cfg(target_os = "linux")]
    let browser_root = {
        let home = std::env::var_os("HOME").ok_or_else(|| {
            AppError::InvalidInput("Could not locate the selected browser profile.".into())
        })?;
        let base = PathBuf::from(home).join(".config");
        match browser_id {
            "chrome" => base.join("google-chrome"),
            "edge" => base.join("microsoft-edge"),
            "brave" => base.join("BraveSoftware").join("Brave-Browser"),
            _ => {
                return Err(AppError::InvalidInput(
                    "The selected browser profile is unsupported.".into(),
                ));
            }
        }
    };

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    return Err(AppError::InvalidInput(
        "Native browser profiles are not supported on this operating system.".into(),
    ));

    if !browser_root.is_dir() {
        return Err(AppError::InvalidInput(
            "The selected browser's user profile was not found.".into(),
        ));
    }
    let profile_name = BRAVE_PROFILE_DIRECTORY.to_string();
    if !browser_root.join(&profile_name).is_dir() {
        return Err(AppError::InvalidInput(
            "The selected browser's active profile was not found.".into(),
        ));
    }
    Ok((browser_root, profile_name))
}

async fn prepare_image_job(
    pool: &SqlitePool,
    idea_id: &str,
    max_attempts: usize,
) -> AppResult<Option<(String, String, String)>> {
    let mut transaction = pool.begin().await?;
    let row = sqlx::query("SELECT image_prompt FROM stock_ideas WHERE id = ?")
        .bind(idea_id)
        .fetch_optional(&mut *transaction)
        .await?
        .ok_or_else(|| AppError::InvalidInput("Selected stock idea was not found.".into()))?;
    let prompt: String = row.try_get("image_prompt")?;
    if prompt.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "This item has no image-generation prompt.".into(),
        ));
    }
    sqlx::query("UPDATE stock_ideas SET image_prompt = image_prompt WHERE id = ?")
        .bind(idea_id)
        .execute(&mut *transaction)
        .await?;
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM jobs j JOIN assets a ON a.id = j.asset_id WHERE a.stock_idea_id = ? AND j.job_type = 'other' AND json_extract(j.payload_json, '$.task') = 'generate_image' AND j.status IN ('pending', 'queued', 'running', 'waiting'))",
    )
    .bind(idea_id)
    .fetch_one(&mut *transaction)
    .await?;
    let already_has_image: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM assets a JOIN asset_files af ON af.asset_id = a.id WHERE a.stock_idea_id = ? AND a.source_type = 'generated' AND a.deleted_at IS NULL AND a.is_archived = 0 AND af.file_type IN ('original', 'preview'))",
    )
    .bind(idea_id)
    .fetch_one(&mut *transaction)
    .await?;
    if active || already_has_image {
        transaction.rollback().await?;
        return Ok(None);
    }
    let existing_asset: Option<String> = sqlx::query_scalar(
        "SELECT id FROM assets WHERE stock_idea_id = ? AND source_type = 'generated' AND deleted_at IS NULL AND is_archived = 0 ORDER BY created_at LIMIT 1",
    )
    .bind(idea_id)
    .fetch_optional(&mut *transaction)
    .await?;
    let asset_id = existing_asset.unwrap_or_else(|| Uuid::new_v4().to_string());
    if !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM assets WHERE id = ?)")
        .bind(&asset_id)
        .fetch_one(&mut *transaction)
        .await?
    {
        sqlx::query("INSERT INTO assets (id, original_filename, status, source_type, created_at, updated_at, stock_idea_id) VALUES (?, ?, 'imported', 'generated', datetime('now'), datetime('now'), ?)")
            .bind(&asset_id)
            .bind(format!("{}.png", idea_id))
            .bind(idea_id)
            .execute(&mut *transaction)
            .await?;
    }
    let job_id = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO jobs (id, asset_id, job_type, status, payload_json, max_attempts, created_at, updated_at) VALUES (?, ?, 'other', 'pending', ?, ?, datetime('now'), datetime('now'))")
        .bind(&job_id)
        .bind(&asset_id)
        .bind(serde_json::json!({"task":"generate_image"}).to_string())
        .bind(max_attempts as i64)
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await?;
    Ok(Some((asset_id, job_id, prompt)))
}

fn run_image_worker(
    profile: &str,
    prompt: &str,
    download_directory: &Path,
    profile_path: &Path,
    executable_path: Option<&str>,
    profile_name: Option<&str>,
    worker_dir: &Path,
    pool: &SqlitePool,
    job_id: &str,
) -> Result<PathBuf, String> {
    let worker_entry = worker_dir.join("dist/index.js");
    if !worker_entry.is_file() {
        return Err("The browser automation worker is not available.".to_string());
    }
    let mut child = Command::new("node")
        .arg(&worker_entry)
        .current_dir(worker_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| {
            "Browser automation runtime is unavailable; Node.js 22.14 or newer is required."
                .to_string()
        })?;
    let request_id = Uuid::new_v4().to_string();
    let mut request = serde_json::json!({
        "protocolVersion": 1,
        "requestId": request_id,
        "operation": "image.generate",
        "payload": {
            "profile": profile,
            "profilePath": profile_path,
            "prompt": prompt,
            "downloadDirectory": download_directory
        }
    });
    if let Some(executable_path) = executable_path {
        request["payload"]["executablePath"] =
            serde_json::Value::String(executable_path.to_string());
    }
    if let Some(profile_name) = profile_name {
        request["payload"]["profileName"] = serde_json::Value::String(profile_name.to_string());
    }
    writeln!(child.stdin.as_mut().unwrap(), "{request}").map_err(|_| {
        "Could not send an image-generation request to the browser worker.".to_string()
    })?;
    drop(child.stdin.take());
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut response_line = String::new();
    let response: serde_json::Value = loop {
        response_line.clear();
        if reader
            .read_line(&mut response_line)
            .map_err(|_| "Could not read the browser worker response.".to_string())?
            == 0
        {
            let mut diagnostic = String::new();
            if let Some(stderr) = child.stderr.take() {
                let _ = stderr.take(8192).read_to_string(&mut diagnostic);
            }
            let exit_status = child.wait().ok();
            let code = exit_status
                .and_then(|status| status.code())
                .map(|code| code.to_string())
                .unwrap_or_else(|| "unknown".to_string());
            let hint = if diagnostic.contains("ERR_MODULE_NOT_FOUND")
                || diagnostic.contains("Cannot find package")
            {
                "Playwright is missing from the browser worker installation"
            } else if diagnostic.contains("bad option")
                || diagnostic.contains("unknown option")
                || diagnostic.contains("experimental-strip-types")
            {
                "the Node.js runtime does not support this worker"
            } else if diagnostic
                .contains("stockforge-browser-worker: unexpected asynchronous failure")
                || diagnostic.contains("stockforge-browser-worker: worker terminated")
            {
                "the browser worker encountered an internal asynchronous failure"
            } else {
                "the worker failed during startup or request handling"
            };
            return Err(format!(
                "Browser worker exited before responding (exit code {code}): {hint}."
            ));
        }
        let value: serde_json::Value = serde_json::from_str(&response_line)
            .map_err(|_| "The browser worker returned an invalid response.".to_string())?;
        if value["requestId"] == request_id {
            let stage = value["progress"].as_str().unwrap_or_default();
            if matches!(stage, "waiting-for-login" | "generating" | "downloading") {
                let status = if stage == "waiting-for-login" || stage == "downloading" {
                    "waiting"
                } else {
                    "running"
                };
                let pool = pool.clone();
                let job_id = job_id.to_string();
                let _ = tauri::async_runtime::block_on(async move {
                    sqlx::query("UPDATE jobs SET status = ?, payload_json = json_set(payload_json, '$.stage', ?), updated_at = datetime('now') WHERE id = ?")
                        .bind(status)
                        .bind(stage)
                        .bind(job_id)
                        .execute(&pool)
                        .await
                });
                continue;
            }
        }
        break value;
    };
    let _ = child.wait();
    if response["success"] != true {
        let message = response["error"]["message"]
            .as_str()
            .unwrap_or("Image generation failed in the browser.")
            .to_string();
        if response["error"]["code"] == "AUTHENTICATION_REQUIRED" {
            return Err(format!("AUTHENTICATION_REQUIRED:{message}"));
        }
        return Err(message);
    }
    let path = response["result"]["filePath"]
        .as_str()
        .ok_or_else(|| "The browser worker did not return a downloaded image.".to_string())?;
    let path = PathBuf::from(path);
    let metadata = std::fs::metadata(&path)
        .map_err(|_| "The downloaded image file is missing.".to_string())?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err("The downloaded image file is empty or invalid.".into());
    }
    Ok(path)
}

async fn run_image_worker_async(
    profile: &str,
    prompt: &str,
    download_directory: &Path,
    profile_path: &Path,
    executable_path: Option<&str>,
    profile_name: Option<&str>,
    worker_dir: &Path,
    pool: &SqlitePool,
    job_id: &str,
) -> Result<PathBuf, String> {
    let profile = profile.to_string();
    let prompt = prompt.to_string();
    let download_directory = download_directory.to_path_buf();
    let profile_path = profile_path.to_path_buf();
    let executable_path = executable_path.map(str::to_string);
    let profile_name = profile_name.map(str::to_string);
    let worker_dir = worker_dir.to_path_buf();
    let pool = pool.clone();
    let job_id = job_id.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        run_image_worker(
            &profile,
            &prompt,
            &download_directory,
            &profile_path,
            executable_path.as_deref(),
            profile_name.as_deref(),
            &worker_dir,
            &pool,
            &job_id,
        )
    })
    .await
    .map_err(|_| "The browser worker stopped unexpectedly.".to_string())?
}

async fn persist_generated_image(
    pool: &SqlitePool,
    storage_root: &Path,
    asset_id: &str,
    source: &Path,
    job_id: &str,
    provider: &str,
) -> AppResult<()> {
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();
    let mime_type = match extension.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "png" => "image/png",
        _ => {
            return Err(AppError::InvalidInput(
                "The downloaded image format is not supported.".into(),
            ));
        }
    };
    let size = std::fs::metadata(source)?.len();
    if size == 0 {
        return Err(AppError::InvalidInput(
            "The downloaded image is empty.".into(),
        ));
    }
    let idea_id: String = sqlx::query_scalar("SELECT stock_idea_id FROM assets WHERE id = ?")
        .bind(asset_id)
        .fetch_one(pool)
        .await?;
    let destination_dir = storage_root.join("originals").join(&idea_id);
    std::fs::create_dir_all(&destination_dir)?;
    let filename = format!("{}.{}", Uuid::new_v4(), extension);
    let destination = destination_dir.join(&filename);
    let mut transaction = pool.begin().await?;
    if let Err(error) = std::fs::copy(source, &destination) {
        let _ = std::fs::remove_file(&destination);
        return Err(error.into());
    }
    let copied_size = match std::fs::metadata(&destination) {
        Ok(metadata) => metadata.len(),
        Err(error) => {
            let _ = std::fs::remove_file(&destination);
            return Err(error.into());
        }
    };
    if copied_size == 0 {
        let _ = std::fs::remove_file(&destination);
        return Err(AppError::InvalidInput("The saved image is empty.".into()));
    }
    let file_id = Uuid::new_v4().to_string();
    let result = async {
        sqlx::query("INSERT INTO asset_files (id, asset_id, file_type, storage_path, filename, mime_type, file_size, created_at) VALUES (?, ?, 'original', ?, ?, ?, ?, datetime('now'))")
            .bind(file_id)
            .bind(asset_id)
            .bind(destination.to_string_lossy().to_string())
            .bind(filename)
            .bind(mime_type)
            .bind(copied_size as i64)
            .execute(&mut *transaction)
            .await?;
        sqlx::query("UPDATE jobs SET status = 'completed', result_json = ?, finished_at = datetime('now'), updated_at = datetime('now'), error_message = NULL WHERE id = ?")
            .bind(serde_json::json!({"provider": provider}).to_string())
            .bind(job_id)
            .execute(&mut *transaction)
            .await?;
        transaction.commit().await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if result.is_err() {
        let _ = std::fs::remove_file(destination);
    }
    result?;
    Ok(())
}

async fn set_image_job_failed(pool: &SqlitePool, job_id: &str, message: &str) -> AppResult<()> {
    sqlx::query("UPDATE jobs SET status = 'failed', error_message = ?, finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
        .bind(message)
        .bind(job_id)
        .execute(pool)
        .await?;
    Ok(())
}
