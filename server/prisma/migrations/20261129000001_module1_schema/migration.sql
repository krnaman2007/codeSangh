-- CreateEnum
CREATE TYPE "MemberRole" AS ENUM ('editor', 'viewer');

-- CreateEnum
CREATE TYPE "NodeType" AS ENUM ('folder', 'file');

-- CreateEnum
CREATE TYPE "ExecBackend" AS ENUM ('judge0', 'environment');

-- CreateEnum
CREATE TYPE "ExecMode" AS ENUM ('environment', 'judge0');

-- CreateEnum
CREATE TYPE "EnvStatus" AS ENUM ('draft', 'building', 'ready', 'failed');

-- CreateEnum
CREATE TYPE "DebugStatus" AS ENUM ('starting', 'running', 'paused', 'ended', 'failed');

-- CreateEnum
CREATE TYPE "AiRole" AS ENUM ('user', 'assistant');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(50) NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "password_hash" TEXT NOT NULL,
    "avatar_color" VARCHAR(7) NOT NULL,
    "preferences" JSONB NOT NULL DEFAULT '{"aiSuggestions":true,"suggestionDelayMs":400}',
    "last_login_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "user_agent" TEXT,
    "ip" TEXT,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "revoked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "projects" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(100) NOT NULL,
    "name_lower" VARCHAR(100) NOT NULL,
    "owner_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_members" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "MemberRole" NOT NULL,
    "invited_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "project_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "file_nodes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "parent_id" UUID,
    "type" "NodeType" NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "name_lower" VARCHAR(100) NOT NULL,
    "language" VARCHAR(20),
    "content" TEXT NOT NULL DEFAULT '',
    "yjs_state" BYTEA,
    "size" INTEGER NOT NULL DEFAULT 0,
    "breakpoints" JSONB NOT NULL DEFAULT '[]',
    "created_by" UUID,
    "last_modified_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "file_nodes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "executions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "file_name" TEXT,
    "file_path" TEXT,
    "language" VARCHAR(20),
    "language_id" INTEGER,
    "backend" "ExecBackend" NOT NULL DEFAULT 'judge0',
    "status" VARCHAR(50),
    "source_code" TEXT,
    "stdin" TEXT,
    "stdout" TEXT,
    "stderr" TEXT,
    "compile_output" TEXT,
    "status_id" INTEGER,
    "status_description" TEXT,
    "exit_code" INTEGER,
    "time" DECIMAL(8,3),
    "memory" INTEGER,
    "duration_ms" INTEGER,
    "judge0_token" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_settings" (
    "project_id" UUID NOT NULL,
    "ai_enabled" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "project_settings_pkey" PRIMARY KEY ("project_id")
);

-- CreateTable
CREATE TABLE "project_environments" (
    "project_id" UUID NOT NULL,
    "runtime" VARCHAR(20) NOT NULL,
    "runtime_version" VARCHAR(20) NOT NULL,
    "dependencies" JSONB NOT NULL DEFAULT '[]',
    "env_vars" JSONB NOT NULL DEFAULT '{}',
    "setup_command" TEXT,
    "run_command" TEXT,
    "execution_mode" "ExecMode" NOT NULL DEFAULT 'environment',
    "config_hash" CHAR(64),
    "image_tag" TEXT,
    "status" "EnvStatus" NOT NULL DEFAULT 'draft',
    "build_log" TEXT,
    "built_at" TIMESTAMPTZ,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "project_environments_pkey" PRIMARY KEY ("project_id")
);

-- CreateTable
CREATE TABLE "debug_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "language" VARCHAR(20) NOT NULL,
    "adapter" VARCHAR(50) NOT NULL,
    "started_by" UUID NOT NULL,
    "status" "DebugStatus" NOT NULL DEFAULT 'running',
    "stop_reason" TEXT,
    "breakpoints" JSONB NOT NULL DEFAULT '[]',
    "current_line" INTEGER,
    "variables" JSONB NOT NULL DEFAULT '{}',
    "call_stack" JSONB NOT NULL DEFAULT '[]',
    "started_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMPTZ,

    CONSTRAINT "debug_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "debug_breakpoints" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "line" INTEGER NOT NULL,
    "condition" TEXT,
    "log_message" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "debug_breakpoints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "git_repos" (
    "project_id" UUID NOT NULL,
    "default_branch" VARCHAR(100) NOT NULL DEFAULT 'main',
    "current_branch" VARCHAR(100) NOT NULL DEFAULT 'main',
    "remote_name" VARCHAR(50) NOT NULL DEFAULT 'origin',
    "remote_url" TEXT,
    "skipped_paths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "last_fetch_at" TIMESTAMPTZ,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "git_repos_pkey" PRIMARY KEY ("project_id")
);

-- CreateTable
CREATE TABLE "git_credentials" (
    "project_id" UUID NOT NULL,
    "username" VARCHAR(100) NOT NULL,
    "token_enc" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "auth_tag" BYTEA NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "git_credentials_pkey" PRIMARY KEY ("project_id")
);

-- CreateTable
CREATE TABLE "git_commits" (
    "project_id" UUID NOT NULL,
    "sha" CHAR(40) NOT NULL,
    "branch" VARCHAR(100) NOT NULL,
    "message" TEXT NOT NULL,
    "parents" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "author_user_id" UUID,
    "author_name" VARCHAR(100) NOT NULL,
    "author_email" VARCHAR(254) NOT NULL,
    "committed_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "git_commits_pkey" PRIMARY KEY ("project_id","sha","branch")
);

-- CreateTable
CREATE TABLE "ai_conversations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" VARCHAR(120),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "ai_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "conversation_id" UUID NOT NULL,
    "role" "AiRole" NOT NULL,
    "content" TEXT NOT NULL,
    "context" JSONB,
    "model" TEXT,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions"("token_hash");

-- CreateIndex
CREATE INDEX "sessions_user_id_idx" ON "sessions"("user_id");

-- CreateIndex
CREATE INDEX "sessions_expires_at_idx" ON "sessions"("expires_at");

-- CreateIndex
CREATE INDEX "projects_owner_id_idx" ON "projects"("owner_id");

-- CreateIndex
CREATE UNIQUE INDEX "projects_owner_id_name_lower_key" ON "projects"("owner_id", "name_lower");

-- CreateIndex
CREATE INDEX "project_members_user_id_idx" ON "project_members"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "project_members_project_id_user_id_key" ON "project_members"("project_id", "user_id");

-- CreateIndex
CREATE INDEX "file_nodes_project_id_idx" ON "file_nodes"("project_id");

-- CreateIndex
CREATE INDEX "file_nodes_parent_id_idx" ON "file_nodes"("parent_id");

-- CreateIndex
CREATE INDEX "executions_project_id_created_at_idx" ON "executions"("project_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "executions_file_id_created_at_idx" ON "executions"("file_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "debug_sessions_project_id_status_idx" ON "debug_sessions"("project_id", "status");

-- CreateIndex
CREATE INDEX "debug_breakpoints_project_id_file_id_idx" ON "debug_breakpoints"("project_id", "file_id");

-- CreateIndex
CREATE UNIQUE INDEX "debug_breakpoints_file_id_line_key" ON "debug_breakpoints"("file_id", "line");

-- CreateIndex
CREATE INDEX "git_commits_project_id_branch_committed_at_idx" ON "git_commits"("project_id", "branch", "committed_at" DESC);

-- CreateIndex
CREATE INDEX "ai_conversations_project_id_user_id_updated_at_idx" ON "ai_conversations"("project_id", "user_id", "updated_at" DESC);

-- CreateIndex
CREATE INDEX "ai_messages_conversation_id_created_at_idx" ON "ai_messages"("conversation_id", "created_at");

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_invited_by_fkey" FOREIGN KEY ("invited_by") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_nodes" ADD CONSTRAINT "file_nodes_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_nodes" ADD CONSTRAINT "file_nodes_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "file_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_nodes" ADD CONSTRAINT "file_nodes_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_nodes" ADD CONSTRAINT "file_nodes_last_modified_by_fkey" FOREIGN KEY ("last_modified_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "executions" ADD CONSTRAINT "executions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "executions" ADD CONSTRAINT "executions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_settings" ADD CONSTRAINT "project_settings_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "debug_sessions" ADD CONSTRAINT "debug_sessions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "debug_sessions" ADD CONSTRAINT "debug_sessions_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "file_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "debug_sessions" ADD CONSTRAINT "debug_sessions_started_by_fkey" FOREIGN KEY ("started_by") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "debug_breakpoints" ADD CONSTRAINT "debug_breakpoints_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "debug_breakpoints" ADD CONSTRAINT "debug_breakpoints_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "file_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "debug_breakpoints" ADD CONSTRAINT "debug_breakpoints_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "git_repos" ADD CONSTRAINT "git_repos_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "git_repos" ADD CONSTRAINT "git_repos_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "git_credentials" ADD CONSTRAINT "git_credentials_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "git_credentials" ADD CONSTRAINT "git_credentials_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "git_commits" ADD CONSTRAINT "git_commits_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "git_commits" ADD CONSTRAINT "git_commits_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ============================================================================
-- Custom Blueprint Section 5 Constraints & Partial / Functional Indexes
-- ============================================================================

-- Root-aware case-insensitive sibling uniqueness (NULL parent_id is distinct in standard B-tree)
CREATE UNIQUE INDEX "file_nodes_name_uq"
  ON "file_nodes" ("project_id", COALESCE("parent_id", '00000000-0000-0000-0000-000000000000'::uuid), "name_lower");

-- Enforce at most one active debug session per project
CREATE UNIQUE INDEX "debug_one_active_idx"
  ON "debug_sessions" ("project_id")
  WHERE "status" IN ('starting', 'running', 'paused');

-- Prefix invite search optimization on users.email
CREATE INDEX "users_email_prefix_idx"
  ON "users" ("email" varchar_pattern_ops);

-- Field validation CHECK constraints (Blueprint Section 5.0 & 13.1)
ALTER TABLE "users"
  ADD CONSTRAINT "users_name_len" CHECK (char_length(btrim("name")) BETWEEN 2 AND 50);

ALTER TABLE "users"
  ADD CONSTRAINT "users_color_fmt" CHECK ("avatar_color" ~ '^#[0-9A-Fa-f]{6}$');

ALTER TABLE "projects"
  ADD CONSTRAINT "projects_name_len" CHECK (char_length(btrim("name")) BETWEEN 1 AND 100);

ALTER TABLE "file_nodes"
  ADD CONSTRAINT "file_nodes_content_size" CHECK (octet_length("content") <= 1000000);

ALTER TABLE "file_nodes"
  ADD CONSTRAINT "file_nodes_type_lang" CHECK (
    ("type" = 'file' AND "language" IS NOT NULL) OR
    ("type" = 'folder' AND "language" IS NULL AND "content" = '')
  );

ALTER TABLE "executions"
  ADD CONSTRAINT "executions_src_len" CHECK ("source_code" IS NULL OR char_length("source_code") <= 200000);

ALTER TABLE "debug_breakpoints"
  ADD CONSTRAINT "debug_breakpoints_line" CHECK ("line" > 0);
