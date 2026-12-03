# Private Cezar cockpit pinned to cezar-run@0.20.0 (ADR 0002).
# Internal / loopback only — no built-in auth. Non-dry needs real agent CLIs + auth mounts.
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g cezar-run@0.20.0 \
  && cezar-run --help >/dev/null

# Same subscription CLIs as the control plane — required when CEZ_DRY_RUN=0.
RUN curl -fsSL https://opencode.ai/v2/install | bash -s -- --version 2.3.0 --no-modify-path \
  && ln -sf /root/.opencode/bin/opencode /usr/local/bin/opencode \
  && opencode --version

RUN curl -fsSL https://claude.ai/install.sh | bash \
  && ln -sf /root/.local/bin/claude /usr/local/bin/claude \
  && claude --version || true

RUN npm install -g @openai/codex@0.173.0 \
  && ln -sf "$(npm root -g)/@openai/codex/bin/codex.js" /usr/local/bin/codex \
  && codex --version || true

WORKDIR /repo
RUN git init \
  && git config user.email "seos-v2@local" \
  && git config user.name "SEOS V2" \
  && git commit --allow-empty -m "seos-v2 cezar probe repo"

# Defaults stay dry/safe; compose overrides for non-dry + terminal.
ENV CEZ_DRY_RUN=1 \
    CEZ_NO_BANNER=1 \
    CEZ_DISPATCH=0 \
    CEZ_REMOTE=1 \
    CEZ_TERMINAL=0 \
    PORT=4321 \
    HOME=/opencode-home \
    XDG_CONFIG_HOME=/opencode-home/.config \
    XDG_DATA_HOME=/opencode-home/.local/share \
    CLAUDE_CONFIG_DIR=/claude-home \
    CODEX_HOME=/codex-home

EXPOSE 4321
HEALTHCHECK --interval=15s --timeout=5s --retries=5 \
  CMD curl -fsS http://127.0.0.1:4321/api/v1/health || exit 1

# Ensure CLIs see mounted auth under $HOME (Cezar + Claude/Codex defaults).
COPY docker-entrypoint.sh /usr/local/bin/seos-cezar-entrypoint.sh
RUN chmod +x /usr/local/bin/seos-cezar-entrypoint.sh
ENTRYPOINT ["/usr/local/bin/seos-cezar-entrypoint.sh"]
CMD ["cezar-run", "--port", "4321", "--no-open", "--bind-host", "0.0.0.0"]
