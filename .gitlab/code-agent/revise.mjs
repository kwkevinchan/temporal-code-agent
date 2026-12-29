#!/usr/bin/env node
/**
 * Start a revise-mode codeAgentWorkflow from a GitLab merge request pipeline.
 *
 * Runs only when the pipeline is a merge request pipeline, the merge request
 * has the code-agent-fix label, the source branch is code-agent/*, and the
 * target branch is not. Discussions and failed job logs are read with a
 * project access token (read_api) and placed under fixed headings. The spec
 * is cut to MAX_SPEC_CHARS (head and tail) before `temporal workflow start`,
 * because the start event keeps the original input.
 *
 * There is no separate author check: the label is the gate.
 *
 * Environment: CI_PIPELINE_SOURCE, CI_MERGE_REQUEST_LABELS,
 * CI_MERGE_REQUEST_SOURCE_BRANCH_NAME, CI_MERGE_REQUEST_TARGET_BRANCH_NAME,
 * CI_MERGE_REQUEST_IID, CI_PROJECT_ID, CI_PROJECT_PATH, CI_PROJECT_URL,
 * CI_API_V4_URL, CI_PIPELINE_ID, CODE_AGENT_GITLAB_TOKEN, TEMPORAL_ADDRESS,
 * optional TEMPORAL_NAMESPACE (default `default`) and CODE_AGENT_APPROVERS.
 */

import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const MAX_SPEC_CHARS = 32_000;
const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,99}$/;
const AGENT_BRANCH_RE = /^code-agent\/[A-Za-z0-9._/-]+$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

/** Matches core's `isRepoPath`: two or more safe slash-separated segments (supports nested GitLab subgroups). */
export function isRepoPath(repo) {
  if (typeof repo !== 'string' || repo.length === 0) return false;
  const parts = repo.split('/');
  if (parts.length < 2) return false;
  return parts.every(part => part !== '.' && part !== '..' && REPO_SEGMENT_RE.test(part));
}
const INSTRUCTION =
  'Address the feedback on the existing merge request. Revise the current branch and do not open a new merge request.';
const EMPTY_NOTE = 'No review comments or failed CI logs were found.';
const LOG_CAP_BYTES = 2_000_000;
const MAX_PAGES = 10;
const MAX_FAILED_JOBS = 5;
const PAGE_SIZE = 100;

/** Same head-and-tail cut as readInput, including the omitted-count marker. */
export function truncateHeadTail(text, maxChars, options = {}) {
  if (maxChars <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;

  const headRatio = options.headRatio ?? 0.4;
  const markerFor = omitted => `\n... [${omitted} characters omitted] ...\n`;

  let omitted = chars.length - maxChars + Array.from(markerFor(chars.length)).length;
  let keep = maxChars - Array.from(markerFor(omitted)).length;
  for (let i = 0; i < 4 && keep > 0; i++) {
    const nextOmitted = chars.length - keep;
    if (nextOmitted === omitted) break;
    omitted = nextOmitted;
    keep = maxChars - Array.from(markerFor(omitted)).length;
  }
  if (keep <= 0) return chars.slice(-maxChars).join('');

  const headLen = Math.floor(keep * headRatio);
  const tailLen = keep - headLen;
  const head = headLen > 0 ? chars.slice(0, headLen).join('') : '';
  const tail = tailLen > 0 ? chars.slice(chars.length - tailLen).join('') : '';
  return `${head}${markerFor(omitted)}${tail}`;
}

export function isBranch(branch) {
  return typeof branch === 'string' && BRANCH_RE.test(branch) && !branch.includes('..');
}

export function isAgentBranch(branch) {
  return isBranch(branch) && AGENT_BRANCH_RE.test(branch);
}

function mustEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

export function readApprovers(raw = process.env.CODE_AGENT_APPROVERS) {
  if (raw === undefined || raw.trim() === '') return undefined;
  const refs = raw.split(',').map(part => part.trim()).filter(Boolean);
  if (refs.length === 0 || refs.length > 20) {
    throw new Error('CODE_AGENT_APPROVERS must list 1 to 20 comma-separated group: or user: refs');
  }
  refs.forEach((ref, index) => {
    if (!/^(group|user):.+$/.test(ref)) {
      throw new Error(`CODE_AGENT_APPROVERS entry ${index + 1} must start with group: or user:`);
    }
  });
  return refs;
}

/**
 * Run a command and keep at most `maxBytes` of stdout (head and tail when the
 * stream is longer). The error text does not include arguments, so a token
 * passed as a header is not printed. Rejects when the process exits non-zero.
 */
function captureOutput(cmd, args, maxBytes) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const headParts = [];
    const tailParts = [];
    let headLen = 0;
    let tailLen = 0;
    let total = 0;
    const headCap = Math.floor(maxBytes * 0.35);
    const tailCap = maxBytes - headCap;
    let stderr = '';
    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    child.on('error', error => {
      fail(new Error(`cannot run ${cmd}: ${error.message}`));
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 8000) stderr += chunk.toString('utf8');
    });
    child.stdout.on('data', chunk => {
      total += chunk.length;
      let rest = chunk;
      if (headLen < headCap) {
        const take = Math.min(rest.length, headCap - headLen);
        headParts.push(rest.subarray(0, take));
        headLen += take;
        rest = rest.subarray(take);
      }
      if (rest.length === 0) return;
      tailParts.push(rest);
      tailLen += rest.length;
      while (tailLen > tailCap && tailParts.length > 0) {
        const extra = tailLen - tailCap;
        if (tailParts[0].length <= extra) {
          tailLen -= tailParts[0].length;
          tailParts.shift();
        } else {
          tailParts[0] = tailParts[0].subarray(extra);
          tailLen -= extra;
        }
      }
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      const head = Buffer.concat(headParts);
      const tail = Buffer.concat(tailParts);
      let text;
      if (total <= maxBytes) {
        text = Buffer.concat([head, tail]).toString('utf8');
      } else {
        const omitted = total - head.length - tail.length;
        text = `${head.toString('utf8')}\n... [log truncated, omitted ${omitted} bytes] ...\n${tail.toString('utf8')}`;
      }
      if (code !== 0) {
        reject(new Error(`${cmd} failed (${code}): ${stderr.slice(0, 500)}`));
        return;
      }
      resolve(text);
    });
  });
}

export function buildSpec({ url, reviews, ci, emptyNote }) {
  const line = url ? `${INSTRUCTION}\n${url}` : INSTRUCTION;
  const parts = [line];
  if (reviews && reviews.trim()) parts.push(`## Review comments\n\n${reviews.trim()}`);
  if (ci && ci.trim()) parts.push(`## CI failure\n\n${ci.trim()}`);
  if (!(reviews && reviews.trim()) && !(ci && ci.trim()) && emptyNote) parts.push(emptyNote);
  return truncateHeadTail(parts.join('\n\n'), MAX_SPEC_CHARS);
}

export function hasFixLabel(raw) {
  return String(raw || '')
    .split(',')
    .map(part => part.trim())
    .includes('code-agent-fix');
}

function formatNote(note) {
  const body = String(note.body || '').trim();
  // Resolved threads are already handled.
  if (!body || note.system || note.resolved === true) return '';
  const user = note.author?.username || 'user';
  const path = note.position?.new_path || note.position?.old_path || '';
  const line = note.position?.new_line ?? note.position?.old_line;
  const where = path ? (line ? `${path}:${line}` : path) : '';
  return where ? `@${user} \`${where}\`: ${body}` : `@${user}: ${body}`;
}

export function formatDiscussions(discussions) {
  const blocks = [];
  for (const discussion of discussions || []) {
    const lines = (discussion.notes || []).map(formatNote).filter(Boolean);
    if (lines.length) blocks.push(lines.join('\n\n'));
  }
  return blocks.join('\n\n');
}

/** Commit identity the agent pushes with (`code-agent <code-agent@users.noreply.github.com>`). */
const AGENT_COMMITTER_NAME = 'code-agent';
const AGENT_COMMITTER_EMAIL = 'code-agent@users.noreply.github.com';

/** `CI_COMMIT_AUTHOR` is `Name <email>`. */
export function isAgentCommitAuthor(raw) {
  const text = String(raw || '').trim();
  const match = /^(.*?)\s*<([^>]*)>\s*$/.exec(text);
  if (!match) return text === AGENT_COMMITTER_NAME;
  return match[2].trim().toLowerCase() === AGENT_COMMITTER_EMAIL || match[1].trim() === AGENT_COMMITTER_NAME;
}

function skip(reason) {
  console.log(reason);
  process.exit(0);
}

async function curlText(token, url, maxBytes) {
  return captureOutput(
    'curl',
    [
      '--silent',
      '--show-error',
      '--fail',
      '--header',
      `PRIVATE-TOKEN: ${token}`,
      '--header',
      'Accept: application/json',
      url,
    ],
    maxBytes,
  );
}

async function curlPages(token, url) {
  const items = [];
  const sep = url.includes('?') ? '&' : '?';
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await curlText(token, `${url}${sep}per_page=${PAGE_SIZE}&page=${page}`, 8 * 1024 * 1024);
    const parsed = JSON.parse(body);
    if (!Array.isArray(parsed) || parsed.length === 0) break;
    items.push(...parsed);
    if (parsed.length < PAGE_SIZE) break;
  }
  return items;
}

function formatCi(pipeline, jobLogs) {
  const id = pipeline.id ?? '';
  const url = pipeline.web_url || '';
  const head = url ? `Pipeline \`${id}\` failed: ${url}` : `Pipeline \`${id}\` failed.`;
  if (!jobLogs.length) return `${head}\n\nNo job log was returned.`;
  return `${head}\n\n${jobLogs.join('\n\n')}`;
}

function startTemporal(workflowId, input) {
  const address = mustEnv('TEMPORAL_ADDRESS');
  const namespace = (process.env.TEMPORAL_NAMESPACE || '').trim() || 'default';
  const result = spawnSync(
    'temporal',
    [
      'workflow',
      'start',
      '--address',
      address,
      '--namespace',
      namespace,
      '--task-queue',
      'code-agent',
      '--type',
      'codeAgentWorkflow',
      '--workflow-id',
      workflowId,
      '--input',
      JSON.stringify(input),
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw new Error(`cannot run temporal: ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

async function main() {
  const sourceKind = process.env.CI_PIPELINE_SOURCE || '';
  const source = process.env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || '';
  const target = process.env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME || '';
  const iid = process.env.CI_MERGE_REQUEST_IID || '';
  if (sourceKind !== 'merge_request_event') skip('skip: not a merge request pipeline');
  if (!hasFixLabel(process.env.CI_MERGE_REQUEST_LABELS || '')) {
    skip('skip: merge request has no code-agent-fix label');
  }
  if (!isAgentBranch(source)) skip(`skip: source branch ${source || '(empty)'} is not a code-agent/* branch`);
  if (!isBranch(target) || isAgentBranch(target)) {
    skip(`skip: target branch ${target || '(empty)'} cannot be used as baseBranch`);
  }
  if (!/^\d+$/.test(iid)) skip('skip: missing merge request iid');

  const token = mustEnv('CODE_AGENT_GITLAB_TOKEN');
  const projectId = mustEnv('CI_PROJECT_ID');
  const repo = mustEnv('CI_PROJECT_PATH');
  // While the label stays on, every push starts another merge request pipeline.
  // A push by the agent itself must not dispatch another revise run.
  if (isAgentCommitAuthor(process.env.CI_COMMIT_AUTHOR || '')) {
    skip('skip: head commit was pushed by the agent');
  }
  if (!isRepoPath(repo)) {
    skip(`skip: invalid project path ${repo}`);
  }
  const api = mustEnv('CI_API_V4_URL').replace(/\/$/, '');
  const pipelineId = mustEnv('CI_PIPELINE_ID');
  const project = encodeURIComponent(projectId);
  const base = `${api}/projects/${project}`;

  const discussions = await curlPages(token, `${base}/merge_requests/${iid}/discussions`);
  const reviews = formatDiscussions(discussions);

  // Merge request pipelines run on `refs/merge-requests/<iid>/head` (or `/merge`),
  // not on the source branch name, so listing pipelines by `ref=<branch>` can miss
  // them. The merge request pipelines endpoint lists every pipeline of this MR.
  const pipelines = await curlPages(token, `${base}/merge_requests/${iid}/pipelines`);
  pipelines.sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
  let ci = '';
  for (const pipeline of pipelines) {
    if (String(pipeline.id) === pipelineId) continue;
    if (pipeline.status && pipeline.status !== 'failed') continue;
    const jobs = await curlPages(token, `${base}/pipelines/${pipeline.id}/jobs`);
    const failedJobs = jobs
      .filter(job => job.status === 'failed' && job.name !== 'code-agent-revise')
      .slice(0, MAX_FAILED_JOBS);
    if (failedJobs.length === 0) continue;
    const jobLogs = [];
    for (const job of failedJobs) {
      const trace = await curlText(token, `${base}/jobs/${job.id}/trace`, LOG_CAP_BYTES);
      const body = trace.trim();
      jobLogs.push(
        body
          ? `Job \`${job.name}\` (${job.id}) failed.\n\n${body}`
          : `Job \`${job.name}\` (${job.id}) failed.\n\nNo job log was returned.`,
      );
    }
    ci = formatCi(pipeline, jobLogs);
    break;
  }

  const projectUrl = (process.env.CI_PROJECT_URL || '').replace(/\/$/, '');
  const mrUrl = projectUrl ? `${projectUrl}/-/merge_requests/${iid}` : '';
  const spec = buildSpec({ url: mrUrl, reviews, ci, emptyNote: EMPTY_NOTE });
  const input = {
    role: 'coder',
    workspaceKey: `mr-${iid}`,
    repo,
    baseBranch: target,
    targetBranch: source,
    spec,
  };
  const approvers = readApprovers();
  if (approvers) input.approvers = approvers;

  const workflowId = `mr-${iid}-revise-${pipelineId}`;
  console.log(`Starting codeAgentWorkflow ${workflowId}`);
  startTemporal(workflowId, input);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
