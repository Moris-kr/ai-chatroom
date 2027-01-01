# AI Chatroom Dockerfile
FROM node:22-alpine

# npm global bin을 PATH에 추가
ENV PATH="/root/.npm-global/bin:/root/.local/bin:${PATH}"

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
RUN mkdir -p /root/.npm-global /root/.local/bin && npm config set prefix /root/.npm-global

# Install Node.js CLI tools (에러 출력하여 디버깅)
RUN npm install -g openclaw 2>&1 | tail -20 || echo "openclaw install failed"
RUN npm install -g @hermes-ai/cli 2>&1 | tail -20 || (npm install -g hermes 2>&1 | tail -20 || echo "hermes install failed")
RUN npm install -g @google/gemini-cli 2>&1 | tail -20 || echo "gemini install failed"
# Note: claude, codex, grok, zcode may not be on npm - skip for now

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies (minimal - zero-dep server)
RUN npm ci --omit=dev 2>/dev/null || true

# Copy source code
COPY . .

# Verify CLI tools are in PATH
RUN echo "PATH=$PATH" && which openclaw hermes gemini zcode claude codex grok agy 2>&1 || true

# Expose port
EXPOSE 8321

# Start server
CMD ["node", "server.mjs"]