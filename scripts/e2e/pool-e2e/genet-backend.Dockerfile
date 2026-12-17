# Argus · pool-e2e 本地构建用的 Genet backend Dockerfile（仅联调，不回提 Genet）
#
# 上游 backend/Dockerfile 依赖华为内网（registry.example.internal、mirrors.example.internal）：
#   1) golang 构建镜像 → golang:1.25-alpine（上游 go.mod 是 go 1.21；本地用可达的 1.25 工具链，
#      已验证可编译最新 main）
#   2) 去掉 apk 内网源改写；GOPROXY 改为可达的 goproxy.cn
#   3) 运行时基础镜像 → alpine:3.20
#   4) 补齐最新 main 新增的 pvc-cleanup 二进制的构建与 COPY（旧版 backend.Dockerfile 没有）
#
# 构建上下文必须是 Genet 源仓根（backend 依赖 ../shared 模块）：
#   docker build -f scripts/e2e/pool-e2e/genet-backend.Dockerfile -t genet-backend:pool-e2e <genet-src>
ARG GO_VERSION=1.25
ARG ALPINE_VERSION=3.20

FROM golang:${GO_VERSION}-alpine AS go-deps
ARG GOPROXY=https://goproxy.cn,direct
RUN apk add --no-cache git
ENV GO111MODULE=on GOPROXY=${GOPROXY} GONOSUMDB=*
WORKDIR /src
COPY backend/go.mod backend/go.sum ./backend/
COPY shared/ ./shared/
WORKDIR /src/backend
RUN go mod download

FROM go-deps AS backend-builder
COPY backend/ /src/backend/
WORKDIR /src/backend
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -o api-server ./cmd/api && \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -o genet-helm-post-renderer ./cmd/helm-post-renderer && \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -o webshell-gateway ./cmd/webshell-gateway && \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -o volcano-diagnoser ./cmd/volcano-diagnoser && \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -o cleanup ./cmd/cleanup && \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -o pvc-cleanup ./cmd/pvc-cleanup && \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -o image-cleanup ./cmd/image-cleanup

FROM alpine:${ALPINE_VERSION}
RUN apk --no-cache add ca-certificates tzdata helm
ENV PATH="/usr/local/bin:${PATH}"
WORKDIR /app
COPY --from=backend-builder /src/backend/api-server /app/
COPY --from=backend-builder /src/backend/genet-helm-post-renderer /usr/local/bin/
COPY --from=backend-builder /src/backend/webshell-gateway /app/
COPY --from=backend-builder /src/backend/volcano-diagnoser /app/
COPY --from=backend-builder /src/backend/cleanup /app/
COPY --from=backend-builder /src/backend/pvc-cleanup /app/
COPY --from=backend-builder /src/backend/image-cleanup /app/
EXPOSE 8080
CMD ["/app/api-server"]
