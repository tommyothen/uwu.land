import { useAuth } from "@clerk/react-router";
import type { ApiKeySummary } from "@uwu/shared";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { deleteKey, listKeys } from "@/lib/api";
import { friendlyError, SESSION_EXPIRED } from "@/lib/errors";

export function KeyList({ prepend, onRevoked }: {
	prepend?: ApiKeySummary;
	onRevoked?: (id: string) => void;
}) {
	const { isLoaded, isSignedIn, getToken } = useAuth();
	const [keys, setKeys] = useState<ApiKeySummary[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState<string | null>(null);
	const [revoking, setRevoking] = useState(false);
	const seenPrepend = useRef<ApiKeySummary | undefined>(undefined);

	// A first page can include a creation that has since been revoked or deleted.
	const createdDuringLoad = useRef<Set<string> | null>(null);

	useEffect(() => {
		// Wait for Clerk to resolve the session; getToken() returns null before
		// isLoaded and would strand the UI on its loading skeleton.
		if (!isLoaded) {
			return;
		}
		if (!isSignedIn) {
			return;
		}
		let cancelled = false;
		const created = new Set<string>();
		createdDuringLoad.current = created;
		(async () => {
			try {
				const token = await getToken();
				if (cancelled) {
					return;
				}
				if (token === null) {
					setError(SESSION_EXPIRED);
					return;
				}
				const page = await listKeys(token);
				if (!cancelled) {
					setKeys((current) => [
						...(current ?? []).filter((row) => created.has(row.id)),
						...page.keys.filter((row) => !created.has(row.id))
					]);
				}
			} catch (err) {
				if (!cancelled) {
					setError(friendlyError(err));
				}
			} finally {
				if (!cancelled) {
					createdDuringLoad.current = null;
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [isLoaded, isSignedIn, getToken]);

	useEffect(() => {
		if (prepend !== undefined && prepend !== seenPrepend.current) {
			seenPrepend.current = prepend;
			createdDuringLoad.current?.add(prepend.id);
			setKeys((current) =>
				current === null
					? [prepend]
					: [prepend, ...current.filter((k) => k.id !== prepend.id)]
			);
		}
	}, [prepend]);

	// The row stays until the API confirms, so a key never looks revoked while it
	// still works.
	async function confirmRevoke(id: string) {
		setRevoking(true);
		setError(null);
		try {
			const token = await getToken();
			if (token === null) {
				setError(SESSION_EXPIRED);
				return;
			}
			await deleteKey(id, token);
			onRevoked?.(id);
			setKeys((current) => current?.filter((k) => k.id !== id) ?? null);
		} catch (err) {
			setError(friendlyError(err));
		} finally {
			setConfirming(null);
			setRevoking(false);
		}
	}

	if (keys === null && error === null) {
		return (
			<div className="mt-8 grid gap-3" aria-hidden>
				{[0, 1].map((i) => (
					<Skeleton
						key={i}
						className="h-14 rounded-lg bg-secondary"
					/>
				))}
			</div>
		);
	}

	if (keys?.length === 0 && error === null) {
		return (
			<p className="mt-8 rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
				No API keys yet. Create one above to call the API.
			</p>
		);
	}

	return (
		<div className="mt-8">
			{error !== null && (
				<p role="alert" className="mb-4 text-sm text-destructive">
					{error}
				</p>
			)}
			<ul className="divide-y divide-border rounded-xl border border-border bg-card">
				{(keys ?? []).map((key) => (
					<li
						key={key.id}
						className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between"
					>
						<div className="min-w-0">
							<p className="text-sm font-medium text-foreground">
								{key.name}
							</p>
							<p className="mt-1 font-mono text-xs text-muted-foreground">
								{key.display_prefix}
							</p>
						</div>
						<div className="flex shrink-0 items-center gap-4 text-sm">
							<span className="text-muted-foreground">
								Created {new Date(key.created_at).toLocaleDateString()}
							</span>
							<span className="text-muted-foreground">
								{key.last_used_at === null
									? "Never used"
									: `Last used ${new Date(key.last_used_at).toLocaleDateString()}`}
							</span>
							{confirming === key.id ? (
								<span className="flex items-center gap-2">
									<Button
										type="button"
										onClick={() => confirmRevoke(key.id)}
										disabled={revoking}
										variant="destructive"
										className="rounded-md px-2.5 py-1 text-xs font-medium"
									>
										{revoking ? "Revoking…" : "Confirm"}
									</Button>
									<Button
										type="button"
										onClick={() => setConfirming(null)}
										disabled={revoking}
										variant="ghost"
										className="text-xs text-muted-foreground transition hover:text-foreground"
									>
										Cancel
									</Button>
								</span>
							) : (
								<Button
									type="button"
									onClick={() => setConfirming(key.id)}
									disabled={revoking}
									variant="ghost"
									className="text-xs text-muted-foreground transition hover:text-destructive"
								>
									Revoke
								</Button>
							)}
						</div>
					</li>
				))}
			</ul>
		</div>
	);
}
