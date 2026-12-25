/** Empties a namespace so keys from an earlier test can't leak in. */
export async function clearKv(namespace: KVNamespace): Promise<void> {
	let cursor: string | undefined;
	do {
		// One call lists 1,000 keys at most.
		const page = await namespace.list({ cursor });
		await Promise.all(page.keys.map((key) => namespace.delete(key.name)));
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor !== undefined);
}
