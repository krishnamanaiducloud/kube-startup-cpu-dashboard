{{/* An unmarked claim predates the switch to 65532. A retained PVC can
     outlive both the Dashboard Deployment and the Helm release. */}}
{{- define "metrics.sqliteID" -}}
{{- $id := "65532" -}}
{{- if or .Release.IsUpgrade .Values.database.sqlite.existingClaim -}}
  {{- $claim := lookup "v1" "PersistentVolumeClaim" .Release.Namespace (include "metrics.claim" .) -}}
  {{- $id = include "metrics.claimID" $claim -}}
{{- end -}}
{{- $id -}}
{{- end }}

{{- define "metrics.claimID" -}}
{{- $annotations := dig "metadata" "annotations" (dict) . -}}
{{- $id := include "metrics.storedValue" (list $annotations "sqlite-id" "1001") -}}
{{- if not (has $id (list "1001" "65532")) -}}
  {{- fail "Unexpected SQLite PVC identity. Verify the volume owner before reusing this claim." -}}
{{- end -}}
{{- $id -}}
{{- end }}

{{- define "metrics.storage" -}}
{{- if eq .Values.database.mode "sqlite" -}}
sqlite/{{ ternary "existing" "managed" (ne .Values.database.sqlite.existingClaim "") }}/{{ include "metrics.claim" . }}
{{- else -}}
postgres/{{ .Values.database.postgres.existingSecret }}
{{- end -}}
{{- end }}

{{- define "metrics.checkStorage" -}}
{{- $root := .root -}}
{{- $db := $root.Values.database -}}
{{- $claim := include "metrics.claim" $root -}}
{{- $legacyClaim := "data-startup-boost-dashboard-0" -}}
{{- $managedClaim := printf "%s-sqlite" $root.Release.Name -}}
{{- $sqlite := eq $db.mode "sqlite" -}}
{{- $old := .deployed -}}
{{- if $old }}
  {{- $annotations := default dict $old.metadata.annotations -}}
  {{- if and (eq (toString $root.Values.dashboard.retentionDays) "") (eq (include "metrics.retentionDays" $root) "30") }}
    {{- range $container := $old.spec.template.spec.containers }}
      {{- if eq $container.name "dashboard" }}
        {{- range $entry := $container.env }}
          {{- if and (eq $entry.name "RETENTION_DAYS") (ne (toString $entry.value) "30") }}
            {{- fail "Preserve the previous dashboard.retentionDays value explicitly to avoid changing the data deletion policy." }}
          {{- end }}
        {{- end }}
      {{- end }}
    {{- end }}
  {{- end }}
  {{- if ne (include "metrics.storedValue" (list $annotations "storage" "")) (include "metrics.storage" $root) }}
    {{- fail "Cannot change an installed database backend, SQLite claim, claim ownership or PostgreSQL Secret in place. Preserve and migrate the data separately." }}
  {{- end }}
{{- else if $root.Release.IsUpgrade }}
  {{- fail "Dashboard Deployment missing. Verify the previous database and recover it before upgrading." }}
{{- end }}
{{- range $controller := list .legacy .legacyPG }}
  {{- if and $controller (or (ne (int $controller.spec.replicas) 0) (gt (int (default dict $controller.status).replicas) 0)) }}
    {{- fail "The previous startup-boost-dashboard workload is still running. Stop it and wait for all writer pods to exit." }}
  {{- end }}
{{- end }}
{{- if and .legacy (or (not $sqlite) (ne $db.sqlite.existingClaim $legacyClaim)) }}
  {{- fail (printf "Legacy StatefulSet detected. Back up the database and reuse database.sqlite.existingClaim=%s" $legacyClaim) }}
{{- end }}
{{- if .legacyPG }}
  {{- if $sqlite }}
    {{- fail "A previous PostgreSQL dashboard exists. Retain its database and select PostgreSQL explicitly." }}
  {{- end }}
  {{- range $container := .legacyPG.spec.template.spec.containers }}
    {{- range $entry := $container.env }}
      {{- if and (eq $entry.name "DATABASE_URL") (ne (dig "valueFrom" "secretKeyRef" "name" "" $entry) $db.postgres.existingSecret) }}
        {{- fail "Reusing the previous PostgreSQL deployment requires its original DATABASE_URL Secret" }}
      {{- end }}
    {{- end }}
  {{- end }}
{{- end }}

{{- $found := false -}}
{{- range $pvc := .claims }}
  {{- $name := $pvc.metadata.name -}}
  {{- $labels := default dict $pvc.metadata.labels -}}
  {{- $dashboard := eq (get $labels "app.kubernetes.io/name") "startup-boost-dashboard" -}}
  {{- if and (eq $name $legacyClaim) (ne $db.sqlite.existingClaim $name) }}
    {{- fail (printf "Legacy database detected. Reuse database.sqlite.existingClaim=%s" $name) }}
  {{- end }}
  {{- if and (or $dashboard (eq $name $managedClaim)) (not $db.sqlite.existingClaim) (or (not $sqlite) $root.Release.IsInstall) }}
    {{- fail (printf "Retained dashboard PVC %s detected. Verify the backup and set database.sqlite.existingClaim explicitly." $name) }}
  {{- end }}
  {{- if and $sqlite (eq $name $claim) }}
    {{- $found = true -}}
    {{- if and $old (ne $root.Values.platform "openshift") }}
      {{- $id := include "metrics.claimID" $pvc -}}
      {{- $context := default dict $old.spec.template.spec.securityContext -}}
      {{- range $field := list "runAsUser" "runAsGroup" "fsGroup" -}}
        {{- if ne (toString (get $context $field)) $id -}}
          {{- fail "SQLite PVC identity differs from the deployed dashboard. Verify the existing volume owner before upgrading." -}}
        {{- end -}}
      {{- end -}}
    {{- end }}
    {{- if or $pvc.metadata.deletionTimestamp (ne $pvc.status.phase "Bound") (eq $pvc.spec.volumeMode "Block") (not (or (has "ReadWriteOnce" $pvc.spec.accessModes) (has "ReadWriteOncePod" $pvc.spec.accessModes))) }}
      {{- fail "SQLite requires an intact, Bound filesystem claim with ReadWriteOnce or ReadWriteOncePod access" }}
    {{- end }}
  {{- end }}
{{- end }}
{{- if and $sqlite (or $db.sqlite.existingClaim $root.Release.IsUpgrade) (not $found) }}
  {{- fail (printf "Required SQLite PVC %s is missing. Refusing to start with empty storage." $claim) }}
{{- end }}
{{- range $pod := .pods }}
  {{- if not (has $pod.status.phase (list "Succeeded" "Failed")) }}
    {{- $labels := default dict $pod.metadata.labels -}}
    {{- $ours := and $old (eq (get $labels "app.kubernetes.io/instance") $root.Release.Name) (eq (get $labels "app.kubernetes.io/component") "dashboard") (eq (get $labels "app.kubernetes.io/name") "startup-boost-dashboard") -}}
    {{- if not $ours }}
      {{- if eq (get $labels "app.kubernetes.io/name") "startup-boost-dashboard" }}
        {{- fail (printf "Previous dashboard pod %s still exists. Wait until it has stopped." $pod.metadata.name) }}
      {{- end }}
      {{- range $volume := $pod.spec.volumes }}
        {{- if and $sqlite $volume.persistentVolumeClaim (eq $volume.persistentVolumeClaim.claimName $claim) }}
          {{- fail (printf "Pod %s still mounts SQLite claim %s" $pod.metadata.name $claim) }}
        {{- end }}
      {{- end }}
    {{- end }}
  {{- end }}
{{- end }}
{{- end }}

{{/* Read pre-rename metadata on existing installations. Never guess when keys disagree. */}}
{{- define "metrics.storedValue" -}}
{{- $annotations := index . 0 -}}
{{- $key := printf "kube-startup-cpu-dashboard/%s" (index . 1) -}}
{{- $previous := printf "kube-startup-cpu-metrics/%s" (index . 1) -}}
{{- if and (hasKey $annotations $key) (hasKey $annotations $previous) (ne (get $annotations $key) (get $annotations $previous)) -}}
  {{- fail "Conflicting database annotations. Verify the previous storage and volume owner." -}}
{{- end -}}
{{- if hasKey $annotations $key -}}{{ get $annotations $key }}
{{- else if hasKey $annotations $previous -}}{{ get $annotations $previous }}
{{- else -}}{{ index . 2 }}{{- end -}}
{{- end }}
