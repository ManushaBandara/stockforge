-- --------------------------------------------------------
-- Host:                         D:\Work\stockforge\stockforge\dev-db\stockforge.db
-- Server version:               3.50.1
-- Server OS:                    
-- HeidiSQL Version:             12.11.0.7065
-- --------------------------------------------------------

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET NAMES  */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;


-- Dumping database structure for stockforge
CREATE DATABASE IF NOT EXISTS "stockforge";
;

-- Dumping structure for table stockforge.activity_events
CREATE TABLE IF NOT EXISTS activity_events (
    id TEXT PRIMARY KEY,

    event_type TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info'
        CHECK (severity IN ('debug', 'info', 'warning', 'error')),

    entity_type TEXT,
    entity_id TEXT,

    message TEXT NOT NULL,
    details_json TEXT,

    created_at TEXT NOT NULL
);
;
CREATE INDEX idx_activity_created
    ON activity_events(created_at DESC);
CREATE INDEX idx_activity_entity
    ON activity_events(entity_type, entity_id);

-- Data exporting was unselected.

-- Dumping structure for table stockforge.app_settings
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
;

-- Data exporting was unselected.

-- Dumping structure for table stockforge.assets
CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARYPRIMARY KEY,
    batch_id TEXT REFERENCES batches(id) ON DELETE SET NULL,
    production_task_id TEXT REFERENCES production_tasks(id) ON DELETE SET NULL,

    original_filename TEXT NOT NULL,
    display_name TEXT,

    content_hash TEXT,
    status TEXT NOT NULL DEFAULT 'imported'
        CHECK (status IN (
            'imported', 'processing', 'metadata_pending',
            'metadata_review', 'ready_to_submit', 'queued',
            'submitting', 'submitted', 'published', 'rejected',
            'failed', 'archived'
        )),

    metadata_status TEXT NOT NULL DEFAULT 'missing'
        CHECK (metadata_status IN (
            'missing', 'generating', 'generated',
            'review_required', 'approved', 'rejected'
        )),

    submission_status TEXT NOT NULL DEFAULT 'not_submitted'
        CHECK (submission_status IN (
            'not_submitted', 'queued', 'uploading',
            'awaiting_confirmation', 'submitted', 'in_review',
            'published', 'rejected', 'failed', 'cancelled'
        )),

    source_type TEXT NOT NULL DEFAULT 'manual'
        CHECK (source_type IN ('manual', 'generated', 'imported', 'other')),
    source_details TEXT,

    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
, stock_idea_id TEXT REFERENCES stock_ideas(id) ON DELETE SET NULL, is_selected INTEGER NOT NULL DEFAULT 0);
CREATE INDEX idx_assets_status
    ON assets(status);
CREATE INDEX idx_assets_batch
    ON assets(batch_id);
CREATE INDEX idx_assets_task
    ON assets(production_task_id);
CREATE INDEX idx_assets_hash
    ON assets(content_hash);
CREATE INDEX idx_assets_created
    ON assets(created_at DESC);
CREATE INDEX idx_assets_stock_idea
ON assets(stock_idea_id);
CREATE UNIQUE INDEX idx_assets_one_selected_per_idea
ON assets(stock_idea_id)
WHERE is_selected = 1
  AND stock_idea_id IS NOT NULL;
CREATE UNIQUE INDEX idx_assets_id_unique_repair ON assets(id);

-- Data exporting was unselected.

-- Dumping structure for table stockforge.asset_files
CREATE TABLE IF NOT EXISTS asset_files (
    id TEXT PRIMARYPRIMARY KEY,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,

    file_type TEXT NOT NULL
        CHECK (file_type IN ('original', 'thumbnail', 'preview', 'processed', 'export', 'other')),

    storage_path TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size INTEGER NOT NULL CHECK (file_size >= 0),

    width INTEGER CHECK (width IS NULL OR width > 0),
    height INTEGER CHECK (height IS NULL OR height > 0),

    checksum TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_asset_files_asset
    ON asset_files(asset_id);
CREATE INDEX idx_asset_files_type
    ON asset_files(asset_id, file_type);

-- Data exporting was unselected.

-- Dumping structure for table stockforge.automation_runs
CREATE TABLE IF NOT EXISTS automation_runs (
    id TEXT PRIMARYPRIMARY KEY,

    run_type TEXT NOT NULL
        CHECK (run_type IN (
            'import', 'processing', 'metadata',
            'submission', 'batch', 'other'
        )),

    name TEXT,

    status TEXT NOT NULL DEFAULT 'idle'
        CHECK (status IN (
            'idle', 'running', 'waiting', 'pausing',
            'paused', 'stopping', 'completed',
            'failed', 'cancelled'
        )),

    total_jobs INTEGER NOT NULL DEFAULT 0,
    completed_jobs INTEGER NOT NULL DEFAULT 0,
    failed_jobs INTEGER NOT NULL DEFAULT 0,
    skipped_jobs INTEGER NOT NULL DEFAULT 0,

    config_json TEXT,

    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_runs_created
    ON automation_runs(created_at DESC);
CREATE INDEX idx_runs_status
    ON automation_runs(status);
CREATE UNIQUE INDEX idx_automation_runs_id_unique_repair ON automation_runs(id);

-- Data exporting was unselected.

-- Dumping structure for table stockforge.batches
CREATE TABLE IF NOT EXISTS batches (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    category TEXT,
    style TEXT,
    target_count INTEGER NOT NULL DEFAULT 0 CHECK (target_count >= 0),
    status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'active', 'paused', 'completed', 'archived')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
);
;

-- Data exporting was unselected.

-- Dumping structure for table stockforge.jobs
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARYPRIMARY KEY,

    run_id TEXT REFERENCES automation_runs(id) ON DELETE SET NULL,
    asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    batch_id TEXT REFERENCES batches(id) ON DELETE SET NULL,

    job_type TEXT NOT NULL
        CHECK (job_type IN (
            'import_asset', 'generate_thumbnail', 'validate_asset',
            'detect_duplicate', 'analyze_image', 'generate_metadata',
            'submit_asset', 'sync_submission_status', 'other'
        )),

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN (
            'pending', 'queued', 'running', 'waiting',
            'paused', 'completed', 'failed', 'cancelled', 'skipped'
        )),

    priority INTEGER NOT NULL DEFAULT 0,

    payload_json TEXT,
    result_json TEXT,

    error_code TEXT,
    error_message TEXT,

    max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),

    scheduled_at TEXT,
    started_at TEXT,
    finished_at TEXT,

    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX idx_jobs_status
    ON jobs(status, priority DESC, created_at);
CREATE INDEX idx_jobs_run
    ON jobs(run_id);
CREATE INDEX idx_jobs_asset
    ON jobs(asset_id);
CREATE INDEX idx_jobs_scheduled
    ON jobs(status, scheduled_at);
CREATE UNIQUE INDEX idx_jobs_id_unique
ON jobs(id);

-- Data exporting was unselected.

-- Dumping structure for table stockforge.job_attempts
CREATE TABLE IF NOT EXISTS job_attempts (
    id TEXT PRIMARYPRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,

    attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),

    status TEXT NOT NULL
        CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),

    error_code TEXT,
    error_message TEXT,

    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),

    UNIQUE (job_id, attempt_number)
);
;
CREATE UNIQUE INDEX idx_job_attempts_id_unique
ON job_attempts(id);

-- Data exporting was unselected.

-- Dumping structure for table stockforge.metadata_keywords
CREATE TABLE IF NOT EXISTS metadata_keywords (
    id TEXT PRIMARYPRIMARY KEY,
    metadata_revision_id TEXT NOT NULL
        REFERENCES metadata_revisions(id) ON DELETE CASCADE,

    keyword TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    created_at TEXT NOT NULL,

    UNIQUE (metadata_revision_id, position)
);
;
CREATE INDEX idx_metadata_keywords_revision
    ON metadata_keywords(metadata_revision_id);

-- Data exporting was unselected.

-- Dumping structure for table stockforge.metadata_revisions
CREATE TABLE IF NOT EXISTS metadata_revisions (
    id TEXT PRIMARYPRIMARY KEY,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,

    revision_number INTEGER NOT NULL CHECK (revision_number > 0),

    title TEXT NOT NULL,
    description TEXT,
    keyword_count INTEGER NOT NULL DEFAULT 0 CHECK (keyword_count >= 0),

    generated_by TEXT NOT NULL DEFAULT 'manual',
    model_name TEXT,
    prompt_template_id TEXT,

    generation_job_id TEXT,

    status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'review_required', 'approved', 'rejected')),

    is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),

    created_at TEXT NOT NULL,
    approved_at TEXT, category TEXT,

    UNIQUE (asset_id, revision_number)
);
;
CREATE INDEX idx_metadata_asset
    ON metadata_revisions(asset_id, revision_number DESC);
CREATE UNIQUE INDEX idx_metadata_current
    ON metadata_revisions(asset_id)
    WHERE is_current = 1;
CREATE UNIQUE INDEX idx_metadata_revisions_id_unique_repair ON metadata_revisions(id);

-- Data exporting was unselected.

-- Dumping structure for table stockforge.production_tasks
CREATE TABLE IF NOT EXISTS production_tasks (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    prompt TEXT,
    notes TEXT,
    target_count INTEGER NOT NULL DEFAULT 1 CHECK (target_count > 0),
    completed_count INTEGER NOT NULL DEFAULT 0 CHECK (completed_count >= 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'active', 'completed', 'failed', 'cancelled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
;
CREATE INDEX idx_production_tasks_batch
    ON production_tasks(batch_id, status);

-- Data exporting was unselected.

-- Dumping structure for table stockforge.stock_ideas
CREATE TABLE IF NOT EXISTS stock_ideas (id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, trend_research_json TEXT, image_prompt TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, keywords_json TEXT NOT NULL, full_json TEXT NOT NULL, created_at TEXT NOT NULL);
;

-- Data exporting was unselected.

/*!40103 SET TIME_ZONE=IFNULL(@OLD_TIME_ZONE, 'system') */;
/*!40101 SET SQL_MODE=IFNULL(@OLD_SQL_MODE, '') */;
/*!40014 SET FOREIGN_KEY_CHECKS=IFNULL(@OLD_FOREIGN_KEY_CHECKS, 1) */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40111 SET SQL_NOTES=IFNULL(@OLD_SQL_NOTES, 1) */;
