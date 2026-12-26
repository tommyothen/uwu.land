import { isRecord } from "./request-utils";

// Only expose the fields used for logging and idempotency decisions.
export async function readStripeError(response: Response) {
	const payload: unknown = await response.json().catch(() => null);
	const error = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
	return {
		type: typeof error?.type === "string" ? error.type : undefined,
		code: typeof error?.code === "string" ? error.code : undefined
	};
}
