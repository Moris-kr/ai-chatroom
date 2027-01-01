# AI Chatroom Dockerfile
FROM node:22-alpine

# npm global bin을 PATH에 추가
ENV PATH="/root/.npm-global/bin:${PATH}"

WORKDIR /app

# Install system dependencies for CLI tools
RUN apk add --no-cache \
    bash \
    curl \
    git \
    python3 \
    py3-pip \
    openssh-client \
    ca-certificates \
    openssl

# npm global 디렉토리 생성
RUN mkdir -p /root/.npm-global && npm config set prefix /root/.npm-global

# Install Node.js CLI tools
RUN npm install -g \
    @anthropic-ai/claude-code \
    @openai/codex \
    @google/gemini-cli \
    openclaw \
    @xai/grok-cli \
    @hermes-ai/cli \
    @z.ai/zcode-cli \
    2>/dev/null || true

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies (minimal - zero-dep server)
RUN npm ci --omit=dev 2>/dev/null || true

# Copy source code
COPY . .

# Expose port
EXPOSE 8321

# Start server
CMD ["node", "server.mjs"]