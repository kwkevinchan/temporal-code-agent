{{- define "tca.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "tca.orchestrator" -}}{{ include "tca.fullname" . }}-orchestrator{{- end -}}
{{- define "tca.sandbox" -}}{{ include "tca.fullname" . }}-sandbox{{- end -}}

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
{{- if and (not $v.llm.existingSecret) (not (and $v.llm.baseUrl $v.llm.apiKey $v.llm.model)) -}}
{{- fail "set llm.existingSecret, or all of llm.baseUrl, llm.apiKey and llm.model" -}}
{{- end -}}
{{- if not (has $v.git.host (list "ssh" "github" "gitlab")) -}}
{{- fail "git.host must be ssh, github or gitlab" -}}
{{- end -}}
{{- if not $v.git.allowedRepos -}}
{{- fail "git.allowedRepos needs at least one owner/name" -}}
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
{{- end -}}
