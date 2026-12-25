export type QrStamp = (typeof import("@/components/postal/qr-stamp"))["QrStamp"];

let pending: Promise<QrStamp | null> | null = null;
let loaded: QrStamp | null = null;

/**
 * Fetches the QR stamp, its dialog and the encoder once. A failed fetch (an open
 * tab after a deploy replaced the hashed file, say) resolves null and clears the
 * cache so the next send tries again. Call this from a user interaction, not from
 * mount, and never make the short link wait for it: a stalled fetch never settles.
 */
export function loadQrStamp(): Promise<QrStamp | null> {
	pending ??= import("@/components/postal/qr-stamp")
		.then((module) => {
			loaded = module.QrStamp;
			return loaded;
		})
		.catch(() => {
			pending = null;
			return null;
		});
	return pending;
}

/** Synchronous peek, so a stamp that is already here renders without a loading state. */
export function getQrStamp(): QrStamp | null {
	return loaded;
}
