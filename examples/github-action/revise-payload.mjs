#!/usr/bin/env node
/**
 * Start a revise-mode codeAgentWorkflow from a GitHub Actions event.
 *
 * Handles three events: a changes_requested review, a failed workflow_run on a
 * pull request, and the code-agent-fix label. The pull request must be from
 * this repository and its head branch must be code-agent/*. Review text is
 * taken only from OWNER, MEMBER, or COLLABORATOR reviews. The label actor
 * must be the repository owner or someone with access on the repository.
 *
 * The spec is cut to MAX_SPEC_CHARS (head and tail) before `temporal workflow
 * start`, because the start event keeps the original input.
 *
 * Environment: GITHUB_EVENT_PATH, GITHUB_EVENT_NAME, GITHUB_REPOSITORY,
 * GITHUB_RUN_ID, TEMPORAL_ADDRESS, optional TEMPORAL_NAMESPACE (default
 * `default`) and CODE_AGENT_APPROVERS (comma-separated group: or user: refs).
 * `gh` reads GH_TOKEN.
 */

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MAX_SPEC_CHARS = 32_000;
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
// `read` is not enough: labelling needs triage or more, and on a public repository
// read access says nothing about trust.
const TRUSTED_PERMISSIONS = new Set(['admin', 'maintain', 'write', 'triage']);
const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,99}$/;
const AGENT_BRANCH_RE = /^code-agent\/[A-Za-z0-9._/-]+$/;
const INSTRUCTION =
  'Address the feedback on the existing pull request. Revise the current branch and do not open a new pull request.';
const EMPTY_NOTE = 'No review comments or failed CI logs were found.';
const LOG_CAP_BYTES = 2_000_000;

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
 * stream is longer). Rejects when the process exits non-zero.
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
        reject(new Error(`${cmd} ${args.join(' ')} failed (${code}): ${stderr.slice(0, 500)}`));
        return;
      }
      resolve(text);
    });
  });
}

async function gh(args, maxBytes = 8 * 1024 * 1024) {
  return (await captureOutput('gh', args, maxBytes)).replace(/\s+$/, '');
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned non-JSON output`);
  }
}

/** `gh api --paginate --slurp` wraps each page. A single array is accepted too. */
async function ghPages(endpoint) {
  const pages = parseJson(await gh(['api', '--paginate', '--slurp', endpoint]), endpoint);
  if (!Array.isArray(pages)) return [];
  return pages.every(page => Array.isArray(page)) ? pages.flat() : pages;
}

function normState(state) {
  return String(state || '').toLowerCase();
}

function formatComment(comment) {
  const body = String(comment.body || '').trim();
  if (!body) return '';
  const path = comment.path || comment.original_path || '';
  const line = comment.line ?? comment.original_line;
  const where = path ? (line ? `${path}:${line}` : path) : '';
  return where ? `- \`${where}\`: ${body}` : `- ${body}`;
}

function formatReviewBlock(review, comments) {
  const login = review.user?.login || 'reviewer';
  const state = review.state ? ` (${review.state})` : '';
  const body = String(review.body || '').trim();
  const notes = (comments || []).map(formatComment).filter(Boolean);
  if (!body && notes.length === 0) return '';
  const lines = [`Review by @${login}${state}`];
  if (body) lines.push(body);
  if (notes.length) lines.push(notes.join('\n'));
  return lines.join('\n\n');
}

function formatCi(meta, logs) {
  const name = meta.name || 'workflow';
  const id = meta.id ?? '';
  const url = meta.url || '';
  const head = url
    ? `Workflow \`${name}\` run ${id} failed: ${url}`
    : `Workflow \`${name}\` run ${id} failed.`;
  const body = String(logs || '').trim();
  return body ? `${head}\n\n${body}` : `${head}\n\nNo job log was returned.`;
}

export function buildSpec({ url, reviews, ci, emptyNote }) {
  const line = url ? `${INSTRUCTION}\n${url}` : INSTRUCTION;
  const parts = [line];
  if (reviews && reviews.trim()) parts.push(`## Review comments\n\n${reviews.trim()}`);
  if (ci && ci.trim()) parts.push(`## CI failure\n\n${ci.trim()}`);
  if (!(reviews && reviews.trim()) && !(ci && ci.trim()) && emptyNote) parts.push(emptyNote);
  return truncateHeadTail(parts.join('\n\n'), MAX_SPEC_CHARS);
}

function prUrl(event, number) {
  if (event.pull_request?.html_url) return event.pull_request.html_url;
  if (event.repository?.html_url) return `${String(event.repository.html_url).replace(/\/$/, '')}/pull/${number}`;
  return '';
}

function sameRepositoryPullRequest(pullRequest, repository) {
  const fullName = pullRequest?.head?.repo?.full_name;
  if (!fullName || fullName !== repository) return false;
  if (pullRequest.head.repo.fork) return false;
  return true;
}

function branchesFromPullRequest(pullRequest) {
  return {
    number: pullRequest.number,
    head: pullRequest.head?.ref || '',
    base: pullRequest.base?.ref || '',
  };
}

function acceptBranches(head, base) {
  if (!isAgentBranch(head)) return `head branch ${head || '(empty)'} is not a code-agent/* branch`;
  if (!isBranch(base) || isAgentBranch(base)) {
    return `base branch ${base || '(empty)'} cannot be used as baseBranch`;
  }
  return '';
}

async function actorIsTrusted(repository, actor) {
  if (!actor) return false;
  const owner = (process.env.GITHUB_REPOSITORY_OWNER || repository.split('/')[0] || '').trim();
  if (owner && actor === owner) return true;
  const child = spawnSync('gh', ['api', `repos/${repository}/collaborators/${actor}/permission`], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  if (child.error) throw new Error(`cannot run gh: ${child.error.message}`);
  if (child.status === 0) {
    const body = parseJson(child.stdout, 'collaborator permission');
    // The legacy `permission` maps `triage` to `read` and `maintain` to `write`;
    // `role_name` carries the actual role, including custom roles.
    const role = typeof body.role_name === 'string' && body.role_name ? body.role_name : body.permission;
    return TRUSTED_PERMISSIONS.has(role);
  }
  const stderr = child.stderr || '';
  const stdout = child.stdout || '';
  const combined = `${stdout}\n${stderr}`;
  if (/HTTP 404/.test(combined) || /"status"\s*:\s*"404"/.test(combined)) return false;
  throw new Error(`could not check label actor: ${stderr.slice(0, 400) || stdout.slice(0, 400)}`);
}

async function reviewComments(repository, number, review) {
  const comments = await ghPages(`repos/${repository}/pulls/${number}/reviews/${review.id}/comments`);
  const block = formatReviewBlock(review, comments);
  if (block) return block;
  const login = review.user?.login || 'reviewer';
  return `Review by @${login} (${review.state || 'changes_requested'}) requested changes.`;
}

async function labelReviewComments(repository, number) {
  const reviews = await ghPages(`repos/${repository}/pulls/${number}/reviews`);
  const comments = await ghPages(`repos/${repository}/pulls/${number}/comments`);
  const byReview = new Map();
  for (const comment of comments) {
    if (!TRUSTED_ASSOCIATIONS.has(comment.author_association)) continue;
    const id = comment.pull_request_review_id;
    if (!byReview.has(id)) byReview.set(id, []);
    byReview.get(id).push(comment);
  }
  const blocks = [];
  const used = new Set();
  for (const review of reviews) {
    if (!TRUSTED_ASSOCIATIONS.has(review.author_association)) continue;
    const state = normState(review.state);
    const reviewCommentsForId = byReview.get(review.id) || [];
    const showBody = state === 'changes_requested' || state === 'commented';
    if (!showBody && reviewCommentsForId.length === 0) continue;
    const shown = showBody ? review : { ...review, body: '' };
    const block = formatReviewBlock(shown, reviewCommentsForId);
    if (block) blocks.push(block);
    used.add(review.id);
  }
  for (const [id, list] of byReview) {
    if (used.has(id)) continue;
    const block = formatReviewBlock({ user: { login: list[0]?.user?.login || 'reviewer' } }, list);
    if (block) blocks.push(block);
  }
  return blocks.join('\n\n');
}

async function failedLogs(repository, runId) {
  return captureOutput('gh', ['run', 'view', String(runId), '--repo', repository, '--log-failed'], LOG_CAP_BYTES);
}

async function latestFailedRun(repository, branch) {
  const runs = parseJson(
    await gh([
      'run',
      'list',
      '--repo',
      repository,
      '--branch',
      branch,
      '--limit',
      '30',
      '--json',
      'databaseId,name,conclusion,url,displayTitle,headBranch,status',
    ]),
    'run list',
  );
  if (!Array.isArray(runs)) return undefined;
  return runs.find(run => run.conclusion === 'failure' && run.name !== 'code-agent-revise');
}

function workflowRunPullRequests(event, repository) {
  const pulls = event.workflow_run?.pull_requests;
  if (!Array.isArray(pulls)) return [];
  const repositoryId = event.repository?.id;
  return pulls.filter(pull => {
    if (!pull?.number || !pull.head?.ref) return false;
    const headId = pull.head?.repo?.id;
    if (headId && repositoryId && String(headId) !== String(repositoryId)) return false;
    const fullName = pull.head?.repo?.full_name;
    if (fullName && fullName !== repository) return false;
    return true;
  });
}

function buildInput({ repository, number, base, head, spec }) {
  const input = {
    role: 'coder',
    workspaceKey: `pr-${number}`,
    repo: repository,
    baseBranch: base,
    targetBranch: head,
    spec,
  };
  const approvers = readApprovers();
  if (approvers) input.approvers = approvers;
  return input;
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

async function decide(eventName, event) {
  const repository = mustEnv('GITHUB_REPOSITORY');
  const runId = mustEnv('GITHUB_RUN_ID');

  if (eventName === 'pull_request_review') {
    const review = event.review || {};
    const pull = event.pull_request;
    if (normState(review.state) !== 'changes_requested') {
      return { action: 'skip', reason: 'skip: review is not changes_requested' };
    }
    if (!TRUSTED_ASSOCIATIONS.has(review.author_association)) {
      return { action: 'skip', reason: 'skip: review author is not OWNER, MEMBER, or COLLABORATOR' };
    }
    if (!sameRepositoryPullRequest(pull, repository)) {
      return { action: 'skip', reason: 'skip: pull request is not from this repository' };
    }
    const { number, head, base } = branchesFromPullRequest(pull);
    const branchError = acceptBranches(head, base);
    if (branchError) return { action: 'skip', reason: `skip: ${branchError}` };
    const reviews = await reviewComments(repository, number, review);
    const spec = buildSpec({ url: prUrl(event, number), reviews, ci: '' });
    return {
      action: 'start',
      workflowId: `pr-${number}-revise-${runId}`,
      input: buildInput({ repository, number, base, head, spec }),
    };
  }

  if (eventName === 'workflow_run') {
    const run = event.workflow_run || {};
    if (run.conclusion !== 'failure') return { action: 'skip', reason: 'skip: workflow run did not fail' };
    if (run.name === 'code-agent-revise' || run.path === '.github/workflows/code-agent-revise.yml') {
      return { action: 'skip', reason: 'skip: ignoring a failure of this revise workflow' };
    }
    const headRepo = run.head_repository?.full_name;
    if (headRepo && headRepo !== repository) {
      return { action: 'skip', reason: 'skip: workflow run head is not this repository' };
    }
    const pulls = workflowRunPullRequests(event, repository);
    if (pulls.length === 0) {
      return { action: 'skip', reason: 'skip: workflow_run has no same-repository pull request' };
    }
    let chosen;
    for (const pull of pulls) {
      const head = pull.head?.ref || '';
      const base = pull.base?.ref || '';
      if (!acceptBranches(head, base)) {
        chosen = { number: pull.number, head, base };
        break;
      }
    }
    if (!chosen) return { action: 'skip', reason: 'skip: no pull request on a code-agent/* head branch' };
    const logs = await failedLogs(repository, run.id);
    const ci = formatCi({ name: run.name, id: run.id, url: run.html_url || run.url }, logs);
    const spec = buildSpec({ url: prUrl(event, chosen.number), reviews: '', ci });
    return {
      action: 'start',
      workflowId: `pr-${chosen.number}-revise-${runId}`,
      input: buildInput({ repository, number: chosen.number, base: chosen.base, head: chosen.head, spec }),
    };
  }

  if (eventName === 'pull_request') {
    if (event.action !== 'labeled' || event.label?.name !== 'code-agent-fix') {
      return { action: 'skip', reason: 'skip: not the code-agent-fix label' };
    }
    const pull = event.pull_request;
    if (!sameRepositoryPullRequest(pull, repository)) {
      return { action: 'skip', reason: 'skip: pull request is not from this repository' };
    }
    const actor = process.env.GITHUB_ACTOR || event.sender?.login || '';
    if (!(await actorIsTrusted(repository, actor))) {
      return { action: 'skip', reason: `skip: label actor ${actor || '(unknown)'} is not an owner, member, or collaborator` };
    }
    const { number, head, base } = branchesFromPullRequest(pull);
    const branchError = acceptBranches(head, base);
    if (branchError) return { action: 'skip', reason: `skip: ${branchError}` };
    const reviews = await labelReviewComments(repository, number);
    const failed = await latestFailedRun(repository, head);
    let ci = '';
    if (failed?.databaseId) {
      const logs = await failedLogs(repository, failed.databaseId);
      ci = formatCi({ name: failed.name, id: failed.databaseId, url: failed.url }, logs);
    }
    const spec = buildSpec({
      url: prUrl(event, number),
      reviews,
      ci,
      emptyNote: EMPTY_NOTE,
    });
    return {
      action: 'start',
      workflowId: `pr-${number}-revise-${runId}`,
      input: buildInput({ repository, number, base, head, spec }),
    };
  }

  return { action: 'skip', reason: `skip: unsupported event ${eventName}` };
}

async function main() {
  const eventName = mustEnv('GITHUB_EVENT_NAME');
  const eventPath = mustEnv('GITHUB_EVENT_PATH');
  const event = parseJson(readFileSync(eventPath, 'utf8'), 'event payload');
  const decision = await decide(eventName, event);
  if (decision.action === 'skip') {
    console.log(decision.reason);
    return;
  }
  console.log(`Starting codeAgentWorkflow ${decision.workflowId}`);
  startTemporal(decision.workflowId, decision.input);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
