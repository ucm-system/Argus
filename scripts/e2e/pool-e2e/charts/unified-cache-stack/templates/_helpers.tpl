{{- /*
pool-e2e 通用 Pod 模板（Deployment.spec.template 与 RBG role standalonePattern.template 共用）
入参 dict: root(根 context), role(roles[] 的一项)
- 节点放置 = Genet 注入的 environment.podTemplate.spec.nodeSelector + role.nodeSelector
- 调度器/容忍/优先级 = Genet 注入的 environment.podTemplate.spec.*
- 队列与 PodGroup 关联注解 = environment.queue / <release>-pg
- 资源 = role.resources.requests/limits + acceleratorResource × acceleratorCount（requests=limits）
*/ -}}
{{- define "pool-e2e.podTemplate" -}}
{{- $root := .root -}}
{{- $role := .role -}}
{{- $env := default dict $root.Values.environment -}}
{{- $pt := default dict (default dict $env.podTemplate).spec -}}
{{- $queue := default "genet-exclusive" $env.queue -}}
metadata:
  labels:
    app.kubernetes.io/name: unified-cache-stack
    app.kubernetes.io/instance: {{ $root.Release.Name }}
    app.kubernetes.io/managed-by: {{ $root.Release.Service }}
    helm-release-name: {{ $root.Release.Name }}
    uc-stack.io/service-role: {{ $role.name }}
  annotations:
    scheduling.volcano.sh/queue-name: {{ $queue | quote }}
    scheduling.k8s.io/group-name: {{ printf "%s-pg" $root.Release.Name | quote }}
    scheduling.volcano.sh/group-name: {{ printf "%s-pg" $root.Release.Name | quote }}
    argus-e2e/fake-device: {{ default "none" (index (default dict $role.nodeSelector) "e2e.argus.io/fake-device") | quote }}
spec:
  schedulerName: {{ default "volcano" $pt.schedulerName }}
{{- if $pt.priorityClassName }}
  priorityClassName: {{ $pt.priorityClassName }}
{{- end }}
{{- $selector := deepCopy (default dict $pt.nodeSelector) }}
{{- range $k, $v := (default dict $role.nodeSelector) }}
{{- $_ := set $selector $k $v }}
{{- end }}
{{- if $selector }}
  nodeSelector:
{{ toYaml $selector | indent 4 }}
{{- end }}
{{- if $pt.tolerations }}
  tolerations:
{{ toYaml $pt.tolerations | indent 4 }}
{{- end }}
  containers:
    - name: {{ default "app" $role.containerName }}
      image: {{ required "roles[].image is required" $role.image | quote }}
      imagePullPolicy: IfNotPresent
      ports:
        - name: http
          containerPort: {{ default 80 $role.containerPort }}
          protocol: TCP
{{- $requests := deepCopy (default dict (default dict $role.resources).requests) }}
{{- $limits := deepCopy (default dict (default dict $role.resources).limits) }}
{{- $accRes := default "" $role.acceleratorResource }}
{{- $accCount := int (default 0 $role.acceleratorCount) }}
{{- if and $accRes (gt $accCount 0) }}
{{- $_ := set $requests $accRes (toString $accCount) }}
{{- $_ := set $limits $accRes (toString $accCount) }}
{{- end }}
{{- if or $requests $limits }}
      resources:
{{- if $requests }}
        requests:
{{ toYaml $requests | indent 10 }}
{{- end }}
{{- if $limits }}
        limits:
{{ toYaml $limits | indent 10 }}
{{- end }}
{{- end }}
{{- end -}}
