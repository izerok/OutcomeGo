# 实施任务与验证记录（Spec 017.7.3）

| 任务编号 | 关联需求/设计 | 任务内容 | 状态 | 验证证据 |
| --- | --- | --- | --- | --- |
| T1 | R1, R2 / D1 | 在 `apps/server/src/services/enterprise-plugin-policy-service.ts` 实现 `fetchEnterprisePackageDefinition`（SHA-256 校验 + `importPackageArchive` + 缓存）、`synthesizeEnterpriseMcpDefinition` 与 `resolveEnterpriseCatalogDefinitions` | DONE | 见 T3 端到端测试与 `@outcomego/server typecheck` |
| T2 | R3 / D2 | 更新 `apps/server/src/services/plugin-service.ts` `catalog()` 合并 Hub 授权的企业插件定义 | DONE | 见 T3 端到端测试 |
| T3 | R1–R3 | 在 `apps/server/test/enterprise-app-plugin-governance.test.ts` 新增途径 3（篡改包 Fail-Closed 拦截 + 正常包下载/安装/Skill 投影）与途径 4（内网 HTTP MCP 合成/Token 鉴权安装/收回清理）测试 | DONE | `bun test apps/server/test/enterprise-plugin-policy-service.test.ts` **4 pass / 0 fail**；`bash scripts/test-db.sh apps/server/test/enterprise-app-plugin-governance.test.ts` **2 pass / 0 fail（36 expect）**；`bun --filter @outcomego/server typecheck` 通过 |
