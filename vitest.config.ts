import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "web/src/**/*.test.tsx"],
    // 每个测试文件独立临时 HOME；用例写入默认 ~/.rao 即失败（AGENTS.md §8）
    setupFiles: ["tests/setup/sandbox-home.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // 真机用例由环境变量/可达性门禁自行 skip，不在配置层隐藏失败
  },
});
