FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      findutils \
      libgit2-dev \
      pkg-config \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /experiment
COPY clone.c run-container.sh ./
RUN cc -std=c99 -O2 -Wall -Wextra -Werror \
      -o /usr/local/bin/libgit2-clone clone.c \
      $(pkg-config --cflags --libs libgit2)

ENTRYPOINT ["/bin/sh", "/experiment/run-container.sh"]
