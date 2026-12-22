# 团队部署用的 TNA 服务端镜像。先在仓库根目录 `npm run build`，再：
#   docker build -t perimeter-agent -f deploy/tna.Dockerfile dist
# 镜像里没有编码 agent：基于它再装一层你要用的命令行，并把登录凭据以环境变量或挂载给它。
FROM node:22-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

RUN apt-get update -qq \
	&& apt-get install -y --no-install-recommends git ca-certificates procps \
	&& rm -rf /var/lib/apt/lists/* \
	&& groupadd -g 10001 perimeter \
	&& useradd -u 10001 -g 10001 -m -d /home/perimeter -s /bin/bash perimeter \
	&& install -d -o 10001 -g 10001 /data

COPY . /opt/perimeter-agent
RUN cd /opt/perimeter-agent && npm install --omit=dev --no-audit --no-fund --no-package-lock \
	&& ln -s /opt/perimeter-agent/src/tna/cli.js /usr/local/bin/tna

USER 10001:10001
WORKDIR /data
ENV TNA_HOME=/data/home
EXPOSE 8788
ENTRYPOINT ["tna"]
CMD ["serve", "/etc/tna/tna.yaml"]
