/** Operator settings for the title and description of a pull or merge request. */
export type ChangeTextSettings = {
  titlePrompt?: string;
  titleFormat?: string;
  /** Path of a mounted template file. It wins over `template`. */
  templateFile?: string;
  template?: string;
};

export function parseChangeTextEnv(env: NodeJS.ProcessEnv = process.env): ChangeTextSettings {
  const titlePrompt = env.PR_TITLE_PROMPT?.trim();
  const titleFormat = env.PR_TITLE_FORMAT?.trim();
  const templateFile = env.PR_DESCRIPTION_TEMPLATE_FILE?.trim();
  const template = env.PR_DESCRIPTION_TEMPLATE?.trim();
  return {
    ...(titlePrompt ? { titlePrompt } : {}),
    ...(titleFormat ? { titleFormat } : {}),
    ...(templateFile ? { templateFile } : {}),
    ...(template ? { template } : {}),
  };
}

/** `WORKFLOW_UI_BASE_URL` followed by the workflow id. Undefined when the variable is not set. */
export function workflowUrlFor(workflowId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const base = env.WORKFLOW_UI_BASE_URL?.trim().replace(/\/+$/, '');
  return base ? `${base}/${encodeURIComponent(workflowId)}` : undefined;
}
