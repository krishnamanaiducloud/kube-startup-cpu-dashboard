{{- define "metrics.labels" -}}
app.kubernetes.io/part-of: kube-startup-cpu-dashboard
app.kubernetes.io/managed-by: {{ .Release.Service | quote }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" | quote }}
{{- end }}

{{- define "metrics.dashboardSelector" -}}
app.kubernetes.io/name: startup-boost-dashboard
app.kubernetes.io/component: dashboard
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end }}

{{- define "metrics.ingesterSelector" -}}
app.kubernetes.io/name: log-ingester
app.kubernetes.io/component: ingester
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end }}

{{- define "metrics.ingesterSA" -}}
{{ .Release.Name }}-ingester
{{- end }}

{{- define "metrics.controllerNamespace" -}}
{{ default .Release.Namespace .Values.controller.namespace }}
{{- end }}

{{/* The reader binding and controller-namespace RBAC must also distinguish
     releases with identical names in different target namespaces. */}}
{{- define "metrics.reader" -}}
{{ .Release.Name }}-reader-{{ .Release.Namespace | sha256sum | trunc 10 }}
{{- end }}

{{- define "metrics.claim" -}}
{{ default (printf "%s-sqlite" .Release.Name) .Values.database.sqlite.existingClaim }}
{{- end }}

{{- define "metrics.image" -}}
image: {{ printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) | quote }}
imagePullPolicy: {{ .Values.image.pullPolicy }}
{{- end }}

{{- define "metrics.securityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: {{ .Values.security.readOnlyRootFilesystem }}
capabilities:
  drop: ["ALL"]
{{- end }}

{{- define "metrics.rolling" -}}
type: RollingUpdate
rollingUpdate:
  maxUnavailable: 0
  maxSurge: 1
{{- end }}

{{- define "metrics.retentionDays" -}}
{{- if ne (toString .Values.dashboard.retentionDays) "" -}}
{{ .Values.dashboard.retentionDays }}
{{- else if or (.Values.database.sqlite.existingClaim) (eq .Values.database.mode "postgres") -}}
0
{{- else -}}
30
{{- end -}}
{{- end }}
