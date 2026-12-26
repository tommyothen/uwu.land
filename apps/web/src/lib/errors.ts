import { type ClientApiError, UwuApiError } from "./api";

/** Friendly copy for stable API error codes; the rest show the API's message. */
const ERROR_COPY: Partial<Record<ClientApiError["code"], string>> = {
	rate_limited: "Too many requests. Please try again later.",
	slug_taken: "That slug is already taken. Try another one.",
	slug_reserved: "That slug is reserved and can't be used.",
	url_banned: "That destination isn't allowed on uwu.land.",
	invalid_body: "Check your input and try again.",
	key_limit:
		"You've reached your API key limit for this plan. Revoke an existing key to create a new one.",
	already_subscribed: "You're already on First-Class.",
	billing_unavailable: "Billing is temporarily unavailable. Please try again.",
	forbidden: "You don't have permission to do that.",
	unauthorized: "You need to be signed in to do that.",
	not_found: "We couldn't find that."
};

/** Shown when Clerk has no token to send, so no request was made. */
export const SESSION_EXPIRED =
	"Your session expired. Refresh and sign in again.";

const FALLBACK = "Something went wrong. Please try again.";

/** Map an unknown thrown value to user-facing copy, keyed on ErrorCode. */
export function friendlyError(error: unknown): string {
	if (error instanceof UwuApiError) {
		return ERROR_COPY[error.code] ?? error.message ?? FALLBACK;
	}
	return FALLBACK;
}
