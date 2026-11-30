.PHONY: start test check backup docker-up docker-down docker-logs clean-data

start:
	npm start

test:
	npm test

check:
	npm run check

backup:
	npm run backup

docker-up:
	docker compose up -d --build

docker-down:
	docker compose down

docker-logs:
	docker compose logs -f agent-chat

# 只删本地开发数据，生产环境请先 npm run backup
clean-data:
	@echo "将删除 ./data 下的开发数据库；生产环境请先备份。按 Ctrl-C 取消，5 秒后继续..."
	@sleep 5
	rm -rf ./data
