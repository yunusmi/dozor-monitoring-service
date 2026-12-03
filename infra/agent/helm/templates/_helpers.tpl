{{- define "dozor-agent.fullname" -}}
{{- default .Release.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "dozor-agent.labels" -}}
app.kubernetes.io/name: dozor-agent
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "dozor-agent.selector" -}}
app.kubernetes.io/name: dozor-agent
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "dozor-agent.tokenSecret" -}}
{{- if .Values.token.existingSecret -}}{{ .Values.token.existingSecret }}{{- else -}}{{ include "dozor-agent.fullname" . }}-token{{- end -}}
{{- end -}}

{{/* Validation: every problem fails the render with a message. */}}
{{- define "dozor-agent.validate" -}}
{{- if not .Values.allowCidrs -}}{{- fail "allowCidrs is required: name the networks the checks may reach, for example --set allowCidrs={10.0.0.0/8}" -}}{{- end -}}
{{- if and (not .Values.region) (not .Values.url) -}}{{- fail "set region (ru or eu) or url" -}}{{- end -}}
{{- if and .Values.region .Values.url -}}{{- fail "set exactly one of region and url" -}}{{- end -}}
{{- if and (not .Values.token.existingSecret) (not .Values.token.value) -}}{{- fail "set token.existingSecret (preferred) or token.value" -}}{{- end -}}
{{- if and .Values.token.existingSecret .Values.token.value -}}{{- fail "set only one of token.existingSecret and token.value" -}}{{- end -}}
{{- if and .Values.ca.existingConfigMap .Values.ca.existingSecret -}}{{- fail "set only one of ca.existingConfigMap and ca.existingSecret" -}}{{- end -}}
{{- if and .Values.discovery.consent (not .Values.discovery.cidrs) -}}{{- fail "discovery.cidrs is required with discovery.consent" -}}{{- end -}}
{{- end -}}
