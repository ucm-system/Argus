# fake-device-plugin 镜像：构建上下文 = 本目录（scripts/e2e/pool-e2e/fake-device-plugin）
#   docker build -t argus-fake-device-plugin:dev scripts/e2e/pool-e2e/fake-device-plugin
# 构建时可通过 --build-arg GOPROXY=... 指定 Go 模块代理（默认 goproxy.cn）。
ARG GO_VERSION=1.25
ARG ALPINE_VERSION=3.20

FROM golang:${GO_VERSION}-alpine AS build
ARG GOPROXY=https://goproxy.cn,direct
ENV GOPROXY=${GOPROXY} GO111MODULE=on CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go ./
RUN go build -trimpath -ldflags "-s -w" -o /out/fake-device-plugin .

FROM alpine:${ALPINE_VERSION}
RUN apk add --no-cache ca-certificates
COPY --from=build /out/fake-device-plugin /fake-device-plugin
ENTRYPOINT ["/fake-device-plugin"]
