/**
 * Structured flops_refs -> tool package auto-open preview helpers for FlopsMobile.
 *
 * Pure offline functions mirroring backend `agent.tools.ref_auto_open` and
 * `flops-chat-ui/refAutoOpenPackages.js`. Previewing pending packages never
 * mutates conversation state or triggers network requests.
 */

import type { FlopsRef } from './flopsRefs';

export const FLOWDOC_DOC_TYPE_AUTO_OPEN_PACKAGES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  document: Object.freeze(['/tools/flowdoc']),
  webpage: Object.freeze(['/tools/flowdoc']),
  paper: Object.freeze(['/tools/flowdoc/paper']),
  transcription: Object.freeze(['/tools/flowdoc/transcription']),
  flowbase: Object.freeze(['/tools/flowdoc/base']),
});

export const DEFAULT_REF_KIND_AUTO_OPEN_PACKAGES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // FlowTask project / task / subtree
  flowtask_project: Object.freeze(['/tools/planning']),
  flowtask_task: Object.freeze(['/tools/planning']),
  flowtask_subtree: Object.freeze(['/tools/planning']),
  // FlowDoc document & excerpt (refined by source.doc_type for paper/transcription/flowbase)
  flowdoc_full: Object.freeze(['/tools/flowdoc']),
  flowdoc_selection: Object.freeze(['/tools/flowdoc']),
  // Local files, code snippets & directories (executor basic; never switches default device)
  local_file_full: Object.freeze(['/tools/on_executor/basic']),
  local_file_lines: Object.freeze(['/tools/on_executor/basic']),
  local_dir: Object.freeze(['/tools/on_executor/basic']),
  // Local Git workspace / commit refs (via local_exec_command in basic; NEVER /tools/github)
  git_commit: Object.freeze(['/tools/on_executor/basic']),
  git_commit_file: Object.freeze(['/tools/on_executor/basic']),
  git_working_file: Object.freeze(['/tools/on_executor/basic']),
  // Interactive terminal refs (traceable term_id only)
  shell_session: Object.freeze(['/tools/on_executor/cocoder']),
  shell_selection: Object.freeze(['/tools/on_executor/cocoder']),
  // CoBrowser built-in browser tab & selection (identity is window_id)
  browser_tab_full: Object.freeze(['/tools/on_executor/cobrowser']),
  browser_tab_selection: Object.freeze(['/tools/on_executor/cobrowser']),
  // Public web URL
  url_full: Object.freeze(['/tools/web_search']),
  // Cross-conversation refs (subagent_get_session lives in /tools/subagent, not root /tools)
  conversation_full: Object.freeze(['/tools/subagent']),
  conversation_message: Object.freeze(['/tools/subagent']),
});

function nonEmptyString(value: unknown): string {
  if (value == null) return '';
  return String(value).trim();
}

function isValidPackagePath(path: unknown): path is string {
  return typeof path === 'string' && path.trim().startsWith('/tools/') && path.trim() !== '/tools';
}

function sourceObject(ref: Record<string, unknown>): Record<string, unknown> | null {
  const source = ref?.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  return source as Record<string, unknown>;
}

type RefValidator = (kind: string, ref: Record<string, unknown>) => boolean;

const DEFAULT_KIND_VALIDATORS: Readonly<Record<string, RefValidator>> = Object.freeze({
  flowtask_project: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.project_id));
  },
  flowtask_task: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && (nonEmptyString(s.project_id) || nonEmptyString(s.task_id)));
  },
  flowtask_subtree: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && (nonEmptyString(s.project_id) || nonEmptyString(s.task_id)));
  },
  flowdoc_full: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.doc_id));
  },
  flowdoc_selection: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.doc_id));
  },
  local_file_full: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.path));
  },
  local_file_lines: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.path));
  },
  local_dir: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.path));
  },
  git_commit: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.repo_path) && (nonEmptyString(s.sha) || nonEmptyString(s.short_sha)));
  },
  git_commit_file: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(
      s
        && nonEmptyString(s.repo_path)
        && (nonEmptyString(s.sha) || nonEmptyString(s.short_sha))
        && nonEmptyString(s.rel_path),
    );
  },
  git_working_file: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.repo_path) && nonEmptyString(s.rel_path));
  },
  shell_session: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.term_id));
  },
  shell_selection: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.term_id));
  },
  browser_tab_full: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.window_id));
  },
  browser_tab_selection: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.window_id));
  },
  url_full: (_k, ref) => {
    const s = sourceObject(ref);
    if (!s) return false;
    const url = nonEmptyString(s.url).toLowerCase();
    return url.startsWith('http://') || url.startsWith('https://');
  },
  conversation_full: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(s && nonEmptyString(s.conversation_id));
  },
  conversation_message: (_k, ref) => {
    const s = sourceObject(ref);
    return Boolean(
      s && nonEmptyString(s.conversation_id) && (nonEmptyString(s.msg_id) || nonEmptyString(s.run_id)),
    );
  },
});

function resolveFlowdocPackages(ref: Record<string, unknown>, fallback: readonly string[]): string[] {
  const s = sourceObject(ref);
  if (!s) return [...fallback];
  const docType = nonEmptyString(s.doc_type).toLowerCase();
  const base = Object.prototype.hasOwnProperty.call(FLOWDOC_DOC_TYPE_AUTO_OPEN_PACKAGES, docType)
    ? FLOWDOC_DOC_TYPE_AUTO_OPEN_PACKAGES[docType]
    : fallback;
  const out = [...base];
  const hostDocId = nonEmptyString(s.host_doc_id);
  const hostDocType = nonEmptyString(s.host_doc_type).toLowerCase();
  if (hostDocId && Object.prototype.hasOwnProperty.call(FLOWDOC_DOC_TYPE_AUTO_OPEN_PACKAGES, hostDocType)) {
    for (const p of FLOWDOC_DOC_TYPE_AUTO_OPEN_PACKAGES[hostDocType]) {
      if (!out.includes(p)) out.push(p);
    }
  }
  return out;
}

export function resolvePendingAutoOpenPackages(
  refs: ReadonlyArray<FlopsRef | Record<string, unknown>> | null | undefined,
  options: {
    openedPackages?: readonly string[];
    overlayPackages?: readonly string[];
    mapping?: Readonly<Record<string, readonly string[]>>;
  } = {},
): string[] {
  if (!Array.isArray(refs) || refs.length === 0) return [];
  const mapping = options.mapping || DEFAULT_REF_KIND_AUTO_OPEN_PACKAGES;
  const alreadyOpen = new Set<string>();
  for (const list of [options.openedPackages, options.overlayPackages]) {
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      if (isValidPackagePath(p)) alreadyOpen.add(p.trim());
    }
  }

  const planned: string[] = [];
  const seen = new Set<string>();
  const addPaths = (paths: readonly string[]) => {
    for (const raw of paths) {
      if (!isValidPackagePath(raw)) continue;
      const p = raw.trim();
      if (alreadyOpen.has(p) || seen.has(p)) continue;
      seen.add(p);
      planned.push(p);
    }
  };

  for (const rawRef of refs) {
    if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) continue;
    const ref = rawRef as Record<string, unknown>;
    const kind = nonEmptyString(ref.kind);
    if (kind && Object.prototype.hasOwnProperty.call(mapping, kind)) {
      const validator = DEFAULT_KIND_VALIDATORS[kind];
      if (!validator || validator(kind, ref)) {
        if (mapping === DEFAULT_REF_KIND_AUTO_OPEN_PACKAGES && (kind === 'flowdoc_full' || kind === 'flowdoc_selection')) {
          addPaths(resolveFlowdocPackages(ref, mapping[kind]));
        } else {
          addPaths(mapping[kind]);
        }
      }
    }
  }
  return planned;
}

export function formatAutoOpenPackagesHint(packagePaths: readonly string[] | null | undefined): string {
  const list = Array.isArray(packagePaths)
    ? packagePaths.map(p => nonEmptyString(p)).filter(Boolean)
    : [];
  if (list.length === 0) return '';
  if (list.length === 1) return `发送后将激活 ${list[0]} 工具包`;
  return `发送后将激活 ${list.join('、')} 工具包`;
}

export function applyToolPackageNavResultToOpened(
  currentOpened: readonly string[] | null | undefined,
  toolName: string | undefined,
  rawResult: unknown,
): string[] {
  const prev = Array.isArray(currentOpened) ? [...currentOpened] : [];
  if (toolName !== 'open_tool_packages' && toolName !== 'close_tool_packages') return prev;
  let obj: unknown = rawResult;
  if (typeof obj === 'string' && obj.trim()) {
    try {
      obj = JSON.parse(obj);
    } catch {
      return prev;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return prev;
  const rec = obj as Record<string, unknown>;
  if (rec.success === false || (rec.error && rec.success !== true)) return prev;
  if (!Array.isArray(rec.opened_tool_packages)) return prev;
  const next = rec.opened_tool_packages.filter(isValidPackagePath).map(p => p.trim());
  if (next.length === prev.length && next.every((v, i) => v === prev[i])) return prev;
  return next;
}
