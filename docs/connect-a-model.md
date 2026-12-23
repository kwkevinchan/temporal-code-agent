# Connect a model

The orchestrator has no built-in model vendor. Every deployment sets `LLM_BASE_URL` and `LLM_MODEL`, plus one authentication mode. The sandbox calls the orchestrator proxy and never receives `LLM_API_KEY` or `LLM_OAUTH_CLIENT_SECRET`.

If a required value is blank, or if `LLM_API_KEY` is set together with any `LLM_OAUTH_*` variable, the orchestrator exits at startup and does not print secret values.

## Static API key

Set `LLM_API_KEY`. The orchestrator sends it to the upstream as `Authorization: Bearer`. Leave `llm.oauth.enabled` at `false`, and leave every `LLM_OAUTH_*` variable unset.

In the Helm chart, put `LLM_BASE_URL`, `LLM_MODEL`, and `LLM_API_KEY` in `llm.existingSecret`, or set `llm.baseUrl`, `llm.apiKey`, and `llm.model` when that secret is empty. The chart then creates the Secret.

## OAuth 2.0 client credentials

Set `llm.oauth.enabled: true` and do not set `LLM_API_KEY`. The orchestrator requests a bearer token with the `client_credentials` grant.

Required:

- `LLM_OAUTH_TOKEN_URL` — token endpoint, `http` or `https`
- `LLM_OAUTH_CLIENT_ID`
- `LLM_OAUTH_CLIENT_SECRET`

Optional: `LLM_OAUTH_SCOPE`, `LLM_OAUTH_AUDIENCE`, and `LLM_OAUTH_REFRESH_SKEW_SECONDS`.

The client secret can come from `llm.existingSecret`, from `llm.oauth.existingSecret` (key `llm.oauth.clientSecretKey`, default `LLM_OAUTH_CLIENT_SECRET`), or from `llm.oauth.clientSecret` when both of those secrets are empty. `llm.existingSecret` may also supply the token URL, client id, scope, audience, and refresh skew.

## Custom role prompts

`AGENT_PROMPT_RESEARCHER` and `AGENT_PROMPT_CODER` replace the entire built-in prompt for that role. Helm maps them to `sandbox.prompts.researcher` and `sandbox.prompts.coder`. An empty value keeps the built-in prompt.

Two suffixes are still appended after a custom prompt: coder memory instructions when `REPO_MEMORY_ENABLED=true`, and the read-only reference-repository notice when a run has reference repositories. [Custom role prompts](./configuration.md#custom-role-prompts) lists what the built-in text covers. Prompts do not enforce security boundaries.

`AGENT_REASONING_EFFORT` is optional. When it is set, every OpenCode model request includes that `reasoning_effort` value. The process does not validate it.

## Settings

| Setting | Default | Reference |
|---|---|---|
| `LLM_BASE_URL` | Required (none) | [Configuration reference](./configuration.md#environment-variables) |
| `LLM_MODEL` | Required (none) | [Configuration reference](./configuration.md#environment-variables) |
| `LLM_API_KEY` | Required when OAuth is off | [Configuration reference](./configuration.md#environment-variables) |
| `LLM_OAUTH_TOKEN_URL` | Required when OAuth is on | [Configuration reference](./configuration.md#environment-variables) |
| `LLM_OAUTH_CLIENT_ID` | Required when OAuth is on | [Configuration reference](./configuration.md#environment-variables) |
| `LLM_OAUTH_CLIENT_SECRET` | Required when OAuth is on | [Configuration reference](./configuration.md#environment-variables) |
| `LLM_OAUTH_SCOPE` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `LLM_OAUTH_AUDIENCE` | Unset | [Configuration reference](./configuration.md#environment-variables) |
| `LLM_OAUTH_REFRESH_SKEW_SECONDS` | `60` | [Configuration reference](./configuration.md#environment-variables) |
| `AGENT_PROMPT_RESEARCHER` | Built-in researcher prompt | [Configuration reference](./configuration.md#custom-role-prompts) |
| `AGENT_PROMPT_CODER` | Built-in coder prompt | [Configuration reference](./configuration.md#custom-role-prompts) |
| `AGENT_REASONING_EFFORT` | Unset | [Configuration reference](./configuration.md#environment-variables) |

`llm.oauth.enabled` defaults to `false`.

Back to the [documentation index](./README.md).
