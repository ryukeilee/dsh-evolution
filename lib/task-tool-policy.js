/**
 * One shared tool-name safety classification for the ACP -> Desktop task
 * channel and the probe preflight.
 *
 * The task channel may only drive bounded, deterministic verification work:
 * it must never become a way for ACP to call the Evolution kernel, delegation,
 * background/scheduling/session/network entry points, or write/shell tools.
 * `isForbiddenTaskTool()` is the single predicate the protocol and the Desktop
 * host share. `PROBE_FORBIDDEN_TOOLS` / `PROBE_FORBIDDEN_PREFIXES` are the
 * pre-existing probe reserves, re-exported here so the probe and the task
 * channel cannot drift into two different lists.
 */

export const PROBE_FORBIDDEN_TOOLS = Object.freeze(new Set([
  'run_code',
  'subagent',
  'subagent_fork',
  'interrupt_agent',
  'send_message',
  'workflow',
  'ralph',
  'create_goal',
  'update_goal',
  'get_goal',
  'exit_plan_mode',
  'plugin_manager',
  'ask_user_question',
  'present',
  'working_directory',
  'todo_write',
  'skill',
]));

export const PROBE_FORBIDDEN_PREFIXES = Object.freeze([
  'evolution_',
  'job_',
  'schedule_',
  'list_',
  'subagent',
  'session_',
  'web_',
]);

// The task channel also refuses obvious write/shell, runtime-inspection,
// delegation/team, worktree, document/office rendering and terminal tools even
// when a host registers them without the probe's normal concurrency-safety
// flag. The official `read_image` tool is read-only like `read` and remains
// allowed when its definition proves `isConcurrencySafe(args) === true`; the
// host workload preflight still requires that proof for it.
const TASK_EXTRA_FORBIDDEN_TOOLS = Object.freeze(new Set([
  'bash',
  'shell',
  'exec',
  'execute',
  'command',
  'terminal',
  'spawn',
  'write',
  'write_file',
  'edit',
  'edit_file',
  'str_replace_editor',
  'pwsh',
  'powershell',
  'cordis_inspect',
  'wait_agent',
  'spawn_teammate',
  'document_render',
  'load_workspace_dependencies',
  'create_worktree',
  'enter_worktree',
  'exit_worktree',
  'lsp',
  'apply_patch',
  'patch',
  'delete_file',
  'remove_file',
  'move_file',
  'create_directory',
]));

const TASK_EXTRA_FORBIDDEN_PREFIXES = Object.freeze([
  'bash_',
  'shell_',
  'exec_',
  'write_',
  'edit_',
  'str_replace_',
  'cordis_',
  'terminal_',
  'team_task_',
  'office_',
  'document_',
  'user_terminal_',
  'worktree_',
  'run_code_',
]);

export function isForbiddenProbeTool(toolName) {
  if (typeof toolName !== 'string' || toolName.length === 0) return true;
  return PROBE_FORBIDDEN_TOOLS.has(toolName)
    || PROBE_FORBIDDEN_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

export function isForbiddenTaskTool(toolName) {
  if (typeof toolName !== 'string' || toolName.length === 0) return true;
  if (isForbiddenProbeTool(toolName)) return true;
  return TASK_EXTRA_FORBIDDEN_TOOLS.has(toolName)
    || TASK_EXTRA_FORBIDDEN_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}
