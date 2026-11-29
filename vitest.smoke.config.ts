import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		name: "smoke",
		environment: "node",
		include: ["test/smoke/**/*.test.ts"],
	},
});
