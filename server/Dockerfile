# Debian, а не Alpine, намеренно: воркспейс проекта монтируется и сюда, и в
# превью-контейнер Арены (node:22-slim), включая node_modules. Нативные модули
# собираются под конкретную libc, поэтому разные базы означают, что установка с
# одной стороны ломает запуск с другой. См. RA-388.
FROM node:22-slim

# ca-certificates обязателен: в node:22-slim корневых сертификатов нет, и git
# по HTTPS падает с `server certificate verification failed`. В Alpine-образе
# они приезжали сами, поэтому при переходе на Debian это всплыло не сразу.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Воркспейсы монтируются с хоста и принадлежат uid 1000, а процесс идёт от root.
# Git из Debian на это ругается `dubious ownership` и отказывается работать;
# в Alpine-сборке проверка не срабатывала. Внутри однопользовательского
# контейнера защищать нечего.
RUN git config --system --add safe.directory '*'

WORKDIR /project/server

ENV NODE_ENV=production

EXPOSE 17373

CMD ["node", "src/server.js"]
