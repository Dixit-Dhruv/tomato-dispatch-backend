import "dotenv/config";
import { z } from "zod";

const environmentSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: z.string().min(32),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  EVAL_ACTORS_ENABLED: z.string().default("false").transform((value) => value === "true"),
  DISPATCH_RADIUS_METERS: z.coerce.number().positive().default(5000),
  OFFER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300)
});

const parsed = environmentSchema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid environment configuration: ${JSON.stringify(parsed.error.issues)}`);
}

export const config = parsed.data;
