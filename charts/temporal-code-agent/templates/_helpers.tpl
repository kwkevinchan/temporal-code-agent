{{- define "tca.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 44 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 44 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "tca.orchestrator" -}}{{ include "tca.fullname" . }}-orchestrator{{- end -}}
{{- define "tca.sandbox" -}}{{ include "tca.fullname" . }}-sandbox{{- end -}}

{{- define "tca.sandboxAuthSecret" -}}{{ .Values.sandbox.auth.existingSecret | default (printf "%s-sandbox-auth" (include "tca.fullname" .)) }}{{- end -}}

{{- define "tca.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{- define "tca.selector" -}}
app.kubernetes.io/name: {{ .root.Chart.Name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "tca.image" -}}
{{- $img := index .root.Values.image .component -}}
{{- printf "%s:%s" $img.repository (default .root.Chart.AppVersion $img.tag) -}}
{{- end -}}

{{- define "tca.llmSecret" -}}
{{- default (printf "%s-llm" (include "tca.fullname" .)) .Values.llm.existingSecret -}}
{{- end -}}

{{/* Pod and container hardening shared by both components. */}}
{{- define "tca.podSecurity" -}}
automountServiceAccountToken: false
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  fsGroup: 1000
  seccompProfile:
    type: RuntimeDefault
{{- end -}}

{{- define "tca.containerSecurity" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities:
    drop: [ALL]
{{- end -}}

{{- define "tca.validate" -}}
{{- $v := .Values -}}
{{- if not $v.temporal.address -}}
{{- fail "temporal.address is required" -}}
{{- end -}}
{{- $sandboxAuth := $v.sandbox.auth -}}
{{- if and $sandboxAuth.existingSecret $sandboxAuth.secret -}}
{{- fail "set either sandbox.auth.existingSecret or sandbox.auth.secret, not both" -}}
{{- end -}}
{{- if and (not $sandboxAuth.existingSecret) (lt (len (toString $sandboxAuth.secret)) 32) -}}
{{- fail "set sandbox.auth.existingSecret, or sandbox.auth.secret with at least 32 characters" -}}
{{- end -}}
{{- $oauth := $v.llm.oauth | default dict -}}
{{- $oauthEnabled := $oauth.enabled | default false -}}
{{- $hasOAuthSkew := and (hasKey $oauth "refreshSkewSeconds") (not (kindIs "invalid" $oauth.refreshSkewSeconds)) (ne (toString $oauth.refreshSkewSeconds) "") -}}
{{- if and $oauthEnabled $v.llm.apiKey -}}
{{- fail "llm.apiKey and llm.oauth.enabled cannot both be set" -}}
{{- end -}}
{{- if $oauthEnabled -}}
{{- if and $oauth.clientSecret $oauth.existingSecret -}}
{{- fail "set either llm.oauth.clientSecret or llm.oauth.existingSecret, not both" -}}
{{- end -}}
{{- if and (not $v.llm.existingSecret) (not (and $v.llm.baseUrl $v.llm.model $oauth.tokenUrl $oauth.clientId (or $oauth.clientSecret $oauth.existingSecret))) -}}
{{- fail "when llm.oauth.enabled is true without llm.existingSecret, set llm.baseUrl, llm.model, llm.oauth.tokenUrl, llm.oauth.clientId, and either llm.oauth.clientSecret or llm.oauth.existingSecret" -}}
{{- end -}}
{{- else -}}
{{- if or $oauth.tokenUrl $oauth.clientId $oauth.clientSecret $oauth.existingSecret $oauth.scope $oauth.audience $hasOAuthSkew -}}
{{- fail "llm.oauth.* fields require llm.oauth.enabled=true" -}}
{{- end -}}
{{- if and (not $v.llm.existingSecret) (not (and $v.llm.baseUrl $v.llm.apiKey $v.llm.model)) -}}
{{- fail "set llm.existingSecret, or all of llm.baseUrl, llm.apiKey and llm.model" -}}
{{- end -}}
{{- end -}}
{{- if not (has $v.git.host (list "ssh" "github" "gitlab")) -}}
{{- fail "git.host must be ssh, github or gitlab" -}}
{{- end -}}
{{- if not $v.git.allowedRepos -}}
{{- fail "git.allowedRepos needs at least one owner/name" -}}
{{- end -}}
{{- if and $v.git.writableRepos (not (kindIs "slice" $v.git.writableRepos)) -}}
{{- fail "git.writableRepos must be a list" -}}
{{- end -}}
{{- if and $v.git.readableRepos (not (kindIs "slice" $v.git.readableRepos)) -}}
{{- fail "git.readableRepos must be a list" -}}
{{- end -}}
{{- if and (eq $v.git.host "ssh") (not $v.git.ssh.existingSecret) -}}
{{- fail "git.ssh.existingSecret is required when git.host=ssh" -}}
{{- end -}}
{{- if and (eq $v.git.host "github") (not (and $v.git.github.appId $v.git.github.existingSecret)) -}}
{{- fail "git.github.appId and git.github.existingSecret are required when git.host=github" -}}
{{- end -}}
{{- if and (eq $v.git.host "gitlab") (not $v.git.gitlab.existingSecret) -}}
{{- fail "git.gitlab.existingSecret is required when git.host=gitlab" -}}
{{- end -}}
{{- if not (has $v.store.type (list "memory" "postgres")) -}}
{{- fail "store.type must be memory or postgres" -}}
{{- end -}}
{{- if and (eq $v.store.type "postgres") (not $v.store.postgres.existingSecret) -}}
{{- fail "store.postgres.existingSecret is required when store.type=postgres" -}}
{{- end -}}
{{- if and (gt (int $v.orchestrator.replicas) 1) (ne $v.store.type "postgres") -}}
{{- fail "orchestrator.replicas > 1 needs store.type=postgres" -}}
{{- end -}}
{{- if $v.mcp.enabled }}
{{- if not (kindIs "slice" (($v.mcp.config).upstreams)) }}
{{- fail "mcp.config.upstreams must be a list when mcp.enabled is true" }}
{{- end }}
{{- range $name, $ref := $v.mcp.staticTokens }}
{{- if not (regexMatch "^[A-Z_][A-Z0-9_]*$" $name) }}
{{- fail (printf "mcp.staticTokens key %s is not an environment variable name" $name) }}
{{- end }}
{{- if or (not $ref.secretName) (not $ref.key) }}
{{- fail (printf "mcp.staticTokens.%s needs secretName and key" $name) }}
{{- end }}
{{- end }}
{{- range $i, $up := $v.mcp.config.upstreams }}
{{- if not (regexMatch "^[a-z0-9][a-z0-9-]{0,31}$" ($up.name | default "")) }}
{{- fail (printf "upstreams[%d].name must match ^[a-z0-9][a-z0-9-]{0,31}$" $i) }}
{{- end }}
{{- if not $up.url }}
{{- fail (printf "upstreams[%d].url is required" $i) }}
{{- end }}
{{- if not (kindIs "slice" $up.tools) }}
{{- fail (printf "upstreams[%d].tools must be a list" $i) }}
{{- end }}
{{- if hasKey $up "writeApproval" }}
{{- if not (kindIs "string" $up.writeApproval) }}
{{- fail (printf "upstreams[%d].writeApproval must be the quoted string off or per-call; unquoted off is a boolean" $i) }}
{{- else if and (ne $up.writeApproval "off") (ne $up.writeApproval "per-call") }}
{{- fail (printf "upstreams[%d].writeApproval must be the quoted string off or per-call" $i) }}
{{- end }}
{{- end }}
{{- $auth := $up.auth | default dict }}
{{- $type := $auth.type | default "" }}
{{- if eq $type "token-exchange" }}
{{- if not (($v.tokenExchange | default dict).enabled | default false) }}
{{- fail (printf "upstreams[%d].auth: auth type token-exchange needs tokenExchange.enabled=true (TOKEN_EXCHANGE_ENABLED)" $i) }}
{{- end }}
{{- if not $auth.audience }}
{{- fail (printf "upstreams[%d].auth.audience is required for token-exchange" $i) }}
{{- end }}
{{- if and (hasKey $auth "twoStageExchange") (not (kindIs "bool" $auth.twoStageExchange)) }}
{{- fail (printf "upstreams[%d].auth.twoStageExchange must be a boolean" $i) }}
{{- end }}
{{- else if eq $type "static" }}
{{- $tok := index $v.mcp.staticTokens ($auth.tokenEnv | default "") }}
{{- if or (not $auth.tokenEnv) (not $tok) (not $tok.secretName) (not $tok.key) }}
{{- fail (printf "upstreams[%d].auth.tokenEnv needs mcp.staticTokens.%s with secretName and key" $i ($auth.tokenEnv | default "")) }}
{{- end }}
{{- else if ne $type "none" }}
{{- fail (printf "upstreams[%d].auth.type must be static, none or token-exchange" $i) }}
{{- end }}
{{- end }}
{{- end }}
{{- end -}}
