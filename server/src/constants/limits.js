/**
 * Application Limits (Blueprint Section 4.3 - constants/limits.js)
 */
export const LIMITS = {
  PROJECTS_PER_USER: 50, // POST /projects
  NODES_PER_PROJECT: 500, // POST /folders, /files
  FOLDER_NESTING_DEPTH: 8, // create / move
  NAME_MIN_LENGTH: 1, // validators + CHECK constraint
  NAME_MAX_LENGTH: 100, // validators + CHECK constraint
  FILE_CONTENT_MAX_BYTES: 1_000_000, // 1 MB (Yjs update guard, PUT content)
  COLLABORATORS_PER_PROJECT: 20, // POST /collaborators
  STDIN_MAX_BYTES: 64 * 1024, // 64 KB
  RUN_RATE_LIMIT: 10, // 10 runs / minute / user
  EXECUTION_HISTORY_LIMIT: 500, // latest 500 per project (auto-prune)
  JUDGE0_CPU_LIMIT_SEC: 5,
  JUDGE0_MEMORY_LIMIT_KB: 128_000,
  VOICE_MAX_PARTICIPANTS: 8, // 8 (mesh)
  TERMINAL_VIRTUAL_LINE_MAX_CHARS: 500,
  TERMINAL_VIRTUAL_RATE_LIMIT: 20, // 20 commands / 10 s per socket
  TERMINAL_VIRTUAL_RATE_WINDOW_MS: 10_000,
  TERMINAL_MAX_PTY_PER_PROJECT: 3,
  DEBUG_MAX_BREAKPOINTS_PER_FILE: 50,
  DEBUG_MAX_DURATION_MS: 30 * 60 * 1000,
  DEBUG_IDLE_TIMEOUT_MS: 10 * 60 * 1000,
  DEBUG_MAX_OUTPUT_BYTES: 1_000_000,
  DEBUG_MAX_VALUE_BYTES: 2048,
  GIT_MAX_REPO_BYTES: 100 * 1024 * 1024,
  GIT_COMMIT_MSG_MAX_CHARS: 500,
};

export default LIMITS;
