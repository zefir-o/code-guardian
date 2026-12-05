FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      findutils \
      git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /tmp/gitoxide-install
RUN curl -fsSLO "https://github.com/GitoxideLabs/gitoxide/releases/download/v0.62.0/gitoxide-max-pure-v0.62.0-x86_64-unknown-linux-musl.tar.gz" \
    && printf '%s  %s\n' \
      'bdd6fa1cb52cee3485d5febd9410da5685e2efce30e7053beb106eda0c7e271e' \
      'gitoxide-max-pure-v0.62.0-x86_64-unknown-linux-musl.tar.gz' \
      > SHA256SUMS \
    && sha256sum -c SHA256SUMS
RUN tar -xzf gitoxide-max-pure-v0.62.0-x86_64-unknown-linux-musl.tar.gz \
      gitoxide-max-pure-v0.62.0-x86_64-unknown-linux-musl/gix \
    && install -m 0755 gitoxide-max-pure-v0.62.0-x86_64-unknown-linux-musl/gix /usr/local/bin/gix

WORKDIR /
ENTRYPOINT ["gix"]
