import { env } from "cloudflare:test";
import { apiKeys, users } from "@uwu/db/schema";
import { drizzle } from "drizzle-orm/d1";
import { hashKey } from "../../src/keys";

type TestKey = { userId: string; keyId: string; secret: string };

export async function addApiKey({ userId, keyId, secret }: TestKey) {
	await drizzle(env.DB).insert(apiKeys).values({
		id: keyId,
		userId,
		name: "Test key",
		keyHash: await hashKey(secret),
		displayPrefix: secret.slice(0, 12)
	}).run();
	return secret;
}

export async function seedKeyForUser({
	tier = "pro",
	emailHash,
	limitedUntil,
	...key
}: TestKey & {
	tier?: "free" | "pro";
	emailHash?: string;
	limitedUntil?: Date;
}) {
	await drizzle(env.DB).insert(users).values({
		id: key.userId,
		tier,
		emailHash,
		limitedUntil
	}).run();
	return addApiKey(key);
}
