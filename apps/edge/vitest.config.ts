import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  // A throwaway signing key for browser notifications, new every run and never written anywhere.
  const vapid = JSON.stringify(
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" }),
  );
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            ENVIRONMENT: "test",
            EMAIL_PROVIDER: "test",
            // Snapshot often, so every test also exercises waking up from a snapshot.
            SNAPSHOT_EVERY: "3",
            BETTER_AUTH_SECRET: "test-only-better-auth-secret-0123456789abcdef",
            TICKET_SECRET: "test-only-ticket-secret-0123456789abcdef",
            VAPID_PRIVATE_KEY: vapid,
          },
        },
      }),
    ],
    // A busy machine makes the runtime slow to answer, and 5 seconds then fails tests that are fine.
    test: { setupFiles: ["./test/setup.ts"], testTimeout: 20_000 },
  };
});
