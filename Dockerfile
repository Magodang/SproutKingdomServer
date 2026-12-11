# Railway 등에서 자동 감지가 실패할 때를 대비한 빌드 설정 (외부 패키지 없음)
FROM node:20-alpine
WORKDIR /app
COPY . .
CMD ["node", "arena-server.js"]
