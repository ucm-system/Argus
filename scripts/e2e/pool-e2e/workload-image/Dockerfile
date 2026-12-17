# Argus pool-e2e · 被 Genet 部署的轻量占位工作负载镜像（本地 build 后 kind load）
# 只需稳定 Running 并监听 80（nginx 静态页），用于占用假加速卡、制造 Volcano 队列/PodGroup 状态。
# 本地构建：docker build -t e2e-nginx:1.0 scripts/e2e/pool-e2e/workload-image
FROM nginx:alpine
RUN printf 'argus pool-e2e fake workload\n' > /usr/share/nginx/html/index.html
