import { ExternalToolError } from './errors.js';
import { type CommandResult, type CommandRunner, NodeCommandRunner } from './exec.js';

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  state: 'open' | 'closed';
  author?: string;
}

export interface GitHubComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface CreatePrOptions {
  cwd: string;
  title: string;
  body: string;
  base?: string;
  head?: string;
  draft?: boolean;
}

export interface PullRequestInfo {
  number: number;
  url: string;
  title: string;
  draft: boolean;
}

export interface BranchProtectionStatus {
  branch: string;
  protected: boolean;
  requiresPullRequest: boolean;
  requiresStatusChecks: boolean;
  requiresCodeOwnerReviews: boolean;
  error?: string;
}

export interface GitHubClient {
  isAuthenticated(cwd?: string): Promise<boolean>;
  listIssuesByLabel(cwd: string, label: string): Promise<GitHubIssue[]>;
  getIssue(cwd: string, issueNumber: number): Promise<GitHubIssue>;
  postIssueComment(cwd: string, issueNumber: number, body: string): Promise<GitHubComment>;
  listIssueComments(cwd: string, issueNumber: number): Promise<GitHubComment[]>;
  createPullRequest(opts: CreatePrOptions): Promise<PullRequestInfo>;
  getBranchProtection(cwd: string, branch?: string): Promise<BranchProtectionStatus>;
}

interface RawGhLabel {
  name?: string;
}

interface RawGhIssue {
  number: number;
  title: string;
  body?: string | null;
  url: string;
  labels?: RawGhLabel[];
  state?: string;
  author?: { login?: string } | null;
}

interface RawGhComment {
  id?: string | number;
  author?: { login?: string } | null;
  body?: string;
  createdAt?: string;
}

interface RawBranchProtection {
  required_pull_request_reviews?: {
    require_code_owner_reviews?: boolean;
  } | null;
  required_status_checks?: unknown;
}

function parseIssue(raw: RawGhIssue): GitHubIssue {
  const normalizedState = raw.state?.toLowerCase() === 'closed' ? 'closed' : 'open';
  const author = raw.author?.login?.trim();
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? '',
    url: raw.url,
    labels: (raw.labels ?? []).map((label) => label.name ?? '').filter((name) => name.length > 0),
    state: normalizedState,
    ...(author && author.length > 0 ? { author } : {}),
  };
}

function parsePrNumberFromUrl(url: string): number {
  const match = /\/pull\/(\d+)/.exec(url);
  return match && match[1] ? Number.parseInt(match[1], 10) : 0;
}

export class GhCliGitHubClient implements GitHubClient {
  private readonly runner: CommandRunner;

  constructor(runner: CommandRunner = new NodeCommandRunner()) {
    this.runner = runner;
  }

  private async execGh(args: string[], cwd: string | undefined, context: string): Promise<CommandResult> {
    const result = await this.runner.run('gh', args, cwd ? { cwd } : {});
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
      throw new ExternalToolError(`gh ${context} failed: ${detail}`, {
        command: `gh ${args.join(' ')}`,
        exitCode: result.exitCode,
        stderr: result.stderr,
      });
    }
    return result;
  }

  async isAuthenticated(cwd?: string): Promise<boolean> {
    const result = await this.runner.run('gh', ['auth', 'status'], cwd ? { cwd } : {});
    return result.exitCode === 0;
  }

  async listIssuesByLabel(cwd: string, label: string): Promise<GitHubIssue[]> {
    const result = await this.execGh(
      ['issue', 'list', '--label', label, '--state', 'open', '--json', 'number,title,body,url,labels,state,author'],
      cwd,
      `issue list --label ${label}`,
    );
    const parsed = JSON.parse(result.stdout) as RawGhIssue[];
    return parsed.map(parseIssue);
  }

  async getIssue(cwd: string, issueNumber: number): Promise<GitHubIssue> {
    const result = await this.execGh(
      ['issue', 'view', String(issueNumber), '--json', 'number,title,body,url,labels,state,author'],
      cwd,
      `issue view ${issueNumber}`,
    );
    const parsed = JSON.parse(result.stdout) as RawGhIssue;
    return parseIssue(parsed);
  }

  async postIssueComment(cwd: string, issueNumber: number, body: string): Promise<GitHubComment> {
    const result = await this.execGh(
      ['issue', 'comment', String(issueNumber), '--body', body],
      cwd,
      `issue comment ${issueNumber}`,
    );
    const match = /#issuecomment-(\d+)/i.exec(result.stdout);
    let commentId = match && match[1] ? match[1] : undefined;
    if (!commentId) {
      try {
        const comments = await this.listIssueComments(cwd, issueNumber);
        const latest = comments[comments.length - 1];
        if (latest?.id) {
          commentId = latest.id;
        }
      } catch {
        // Fallback below if comment listing fails.
      }
    }
    return {
      id: commentId ?? `comment-${Date.now()}`,
      author: 'gh-cli',
      body,
      createdAt: new Date().toISOString(),
    };
  }

  async listIssueComments(cwd: string, issueNumber: number): Promise<GitHubComment[]> {
    const result = await this.execGh(
      ['issue', 'view', String(issueNumber), '--json', 'comments'],
      cwd,
      `issue view ${issueNumber} comments`,
    );
    const parsed = JSON.parse(result.stdout) as { comments?: RawGhComment[] };
    return (parsed.comments ?? []).map((comment, idx) => ({
      id: comment.id !== undefined ? String(comment.id) : `comment-${idx}`,
      author: comment.author?.login ?? 'unknown',
      body: comment.body ?? '',
      createdAt: comment.createdAt ?? '',
    }));
  }

  async createPullRequest(opts: CreatePrOptions): Promise<PullRequestInfo> {
    const args = ['pr', 'create', '--title', opts.title, '--body', opts.body];
    if (opts.base) {
      args.push('--base', opts.base);
    }
    if (opts.head) {
      args.push('--head', opts.head);
    }
    if (opts.draft) {
      args.push('--draft');
    }
    const result = await this.execGh(args, opts.cwd, 'pr create');
    const url = result.stdout.trim();
    return {
      number: parsePrNumberFromUrl(url),
      url,
      title: opts.title,
      draft: opts.draft ?? false,
    };
  }

  async getBranchProtection(cwd: string, branch = 'main'): Promise<BranchProtectionStatus> {
    const repoResult = await this.runner.run(
      'gh',
      ['repo', 'view', '--json', 'nameWithOwner'],
      { cwd },
    );
    if (repoResult.exitCode !== 0) {
      return {
        branch,
        protected: false,
        requiresPullRequest: false,
        requiresStatusChecks: false,
        requiresCodeOwnerReviews: false,
        error: repoResult.stderr.trim() || 'Unable to inspect repository via gh CLI',
      };
    }

    const repoData = JSON.parse(repoResult.stdout) as { nameWithOwner?: string };
    const nameWithOwner = repoData.nameWithOwner;
    if (!nameWithOwner) {
      return {
        branch,
        protected: false,
        requiresPullRequest: false,
        requiresStatusChecks: false,
        requiresCodeOwnerReviews: false,
        error: 'Repository nameWithOwner is unavailable',
      };
    }

    const apiResult = await this.runner.run(
      'gh',
      ['api', `repos/${nameWithOwner}/branches/${encodeURIComponent(branch)}/protection`],
      { cwd },
    );
    if (apiResult.exitCode !== 0) {
      const stderr = apiResult.stderr.trim();
      const notProtected = /404|not protected/i.test(stderr);
      return {
        branch,
        protected: false,
        requiresPullRequest: false,
        requiresStatusChecks: false,
        requiresCodeOwnerReviews: false,
        ...(notProtected ? {} : { error: stderr || 'Unable to read branch protection' }),
      };
    }

    const protection = JSON.parse(apiResult.stdout) as RawBranchProtection;
    return {
      branch,
      protected: true,
      requiresPullRequest: protection.required_pull_request_reviews != null,
      requiresStatusChecks: protection.required_status_checks != null,
      requiresCodeOwnerReviews:
        protection.required_pull_request_reviews?.require_code_owner_reviews === true,
    };
  }
}

export class MockGitHubClient implements GitHubClient {
  authenticated: boolean;
  readonly issues = new Map<number, GitHubIssue>();
  readonly comments = new Map<number, GitHubComment[]>();
  readonly pullRequests: PullRequestInfo[] = [];
  branchProtection: BranchProtectionStatus;
  private nextCommentId = 1;

  constructor(options?: {
    authenticated?: boolean;
    issues?: GitHubIssue[];
    branchProtection?: BranchProtectionStatus;
  }) {
    this.authenticated = options?.authenticated ?? true;
    this.branchProtection = options?.branchProtection ?? {
      branch: 'main',
      protected: false,
      requiresPullRequest: false,
      requiresStatusChecks: false,
      requiresCodeOwnerReviews: false,
    };
    if (options?.issues) {
      for (const issue of options.issues) {
        this.seedIssue(issue);
      }
    }
  }

  seedIssue(issue: GitHubIssue): void {
    this.issues.set(issue.number, { ...issue, labels: [...issue.labels] });
    if (!this.comments.has(issue.number)) {
      this.comments.set(issue.number, []);
    }
  }

  async isAuthenticated(): Promise<boolean> {
    return this.authenticated;
  }

  async listIssuesByLabel(_cwd: string, label: string): Promise<GitHubIssue[]> {
    return [...this.issues.values()].filter(
      (issue) => issue.state === 'open' && issue.labels.includes(label),
    );
  }

  async getIssue(_cwd: string, issueNumber: number): Promise<GitHubIssue> {
    const issue = this.issues.get(issueNumber);
    if (!issue) {
      throw new ExternalToolError(`Issue #${issueNumber} not found`, {
        command: `gh issue view ${issueNumber}`,
        exitCode: 1,
      });
    }
    return { ...issue, labels: [...issue.labels] };
  }

  async postIssueComment(_cwd: string, issueNumber: number, body: string): Promise<GitHubComment> {
    const comment: GitHubComment = {
      id: `mock-comment-${this.nextCommentId++}`,
      author: 'mock-bot',
      body,
      createdAt: new Date().toISOString(),
    };
    const existing = this.comments.get(issueNumber) ?? [];
    existing.push(comment);
    this.comments.set(issueNumber, existing);
    return comment;
  }

  async listIssueComments(_cwd: string, issueNumber: number): Promise<GitHubComment[]> {
    return [...(this.comments.get(issueNumber) ?? [])];
  }

  async createPullRequest(opts: CreatePrOptions): Promise<PullRequestInfo> {
    const number = this.pullRequests.length + 1;
    const pr: PullRequestInfo = {
      number,
      url: `https://github.com/example/repo/pull/${number}`,
      title: opts.title,
      draft: opts.draft ?? false,
    };
    this.pullRequests.push(pr);
    return pr;
  }

  async getBranchProtection(_cwd: string, branch = 'main'): Promise<BranchProtectionStatus> {
    return { ...this.branchProtection, branch };
  }
}
