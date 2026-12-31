{{/* The optional Route or Ingress reaches this OIDC proxy. The ingester
     uses the separate, private dashboard Service. */}}
{{- define "metrics.oauthProxy" -}}
- name: oauth2-proxy
  image: {{ required "route.proxyImage is required for the OpenShift Route" .Values.route.proxyImage | quote }}
  imagePullPolicy: IfNotPresent
  args:
    - --provider=oidc
    - --http-address=0.0.0.0:4180
    - --upstream=http://127.0.0.1:8080
    - --proxy-prefix=/boost-dashboard/oauth2
    - --cookie-path=/boost-dashboard
    - --cookie-name=__Secure-boost-dashboard-auth
    - --cookie-secure=true
    - --cookie-samesite=lax
    - --cookie-expire=8h
    - --cookie-refresh=1h
    - --email-domain=*
    - --reverse-proxy=true
    - --skip-provider-button=true
    - --pass-access-token=false
    - --pass-authorization-header=false
    - --set-authorization-header=false
    - --set-xauthrequest=false
    - --silence-ping-logging=true
  envFrom:
    - secretRef:
        name: {{ required "route.existingSecret must name an existing OAuth2 Proxy Secret" (default .Values.route.existingSecret .Values.auth.existingSecret) | quote }}
  ports:
    - name: oauth-proxy
      containerPort: 4180
      protocol: TCP
  startupProbe:
    httpGet: {path: /ping, port: oauth-proxy}
    failureThreshold: 30
    periodSeconds: 2
  readinessProbe:
    httpGet: {path: /ready, port: oauth-proxy}
    periodSeconds: 10
    timeoutSeconds: 3
  livenessProbe:
    httpGet: {path: /ping, port: oauth-proxy}
    periodSeconds: 30
    timeoutSeconds: 3
  resources:
    requests: {cpu: 20m, memory: 32Mi}
    limits: {cpu: 200m, memory: 128Mi}
  securityContext:
    allowPrivilegeEscalation: false
    capabilities:
      drop: ["ALL"]
    readOnlyRootFilesystem: true
    runAsNonRoot: true
{{- end -}}
