import { useAuth } from "@clerk/react-router";
import type { LinkSummary } from "@uwu/shared";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Stamp } from "@/components/postal/stamp";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { deleteLink, listLinks } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { friendlyError, SESSION_EXPIRED } from "@/lib/errors";

export function LinkTable({ prepend }: { prepend?: LinkSummary }) {
	const { isLoaded, isSignedIn, getToken } = useAuth();
	const [links, setLinks] = useState<LinkSummary[] | null>(null);
	const [cursor, setCursor] = useState<string | undefined>(undefined);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState<string | null>(null);
	const [deleting, setDeleting] = useState(false);
	const seenPrepend = useRef<LinkSummary | undefined>(undefined);

	// A cursor can overlap a local creation in the same second. Ignore all
	// slugs already seen when the request starts, even if deleted before it ends.
	const skipPageSlugs = useRef<Set<string> | null>(null);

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
		skipPageSlugs.current = created;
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
				const page = await listLinks(token, undefined);
				if (!cancelled) {
					setLinks((current) => [
						...(current ?? []).filter((row) => created.has(row.slug)),
						...page.links.filter((row) => !created.has(row.slug))
					]);
					setCursor(page.cursor);
				}
			} catch (err) {
				if (!cancelled) {
					setError(friendlyError(err));
				}
			} finally {
				if (!cancelled) {
					skipPageSlugs.current = null;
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
			skipPageSlugs.current?.add(prepend.slug);
			setLinks((current) =>
				current === null
					? [prepend]
					: [prepend, ...current.filter((l) => l.slug !== prepend.slug)]
			);
		}
	}, [prepend]);

	const loadMore = useCallback(async () => {
		if (cursor === undefined || busy) {
			return;
		}
		const seen = new Set(links?.map(link => link.slug));
		skipPageSlugs.current = seen;
		setBusy(true);
		setError(null);
		try {
			const token = await getToken();
			if (token === null) {
				setError(SESSION_EXPIRED);
				return;
			}
			const page = await listLinks(token, cursor);
			setLinks((current) => [
				...(current ?? []),
				...page.links.filter(link => !seen.has(link.slug))
			]);
			setCursor(page.cursor);
		} catch (err) {
			setError(friendlyError(err));
		} finally {
			skipPageSlugs.current = null;
			setBusy(false);
		}
	}, [cursor, busy, getToken, links]);

	// The row stays until the API confirms, so a live link never looks deleted.
	const confirmDelete = useCallback(
		async (slug: string) => {
			setDeleting(true);
			setError(null);
			try {
				const token = await getToken();
				if (token === null) {
					setError(SESSION_EXPIRED);
					return;
				}
				await deleteLink(slug, token);
				setLinks((current) => current?.filter((l) => l.slug !== slug) ?? null);
			} catch (err) {
				setError(friendlyError(err));
			} finally {
				setConfirming(null);
				setDeleting(false);
			}
		},
		[getToken]
	);

	if (links === null && error === null) {
		return (
			<div className="mt-8 grid gap-3" aria-hidden>
				{[0, 1, 2].map((i) => (
					<Skeleton
						key={i}
						className="h-14 rounded-lg bg-secondary"
					/>
				))}
			</div>
		);
	}

	if (links?.length === 0 && cursor === undefined && error === null) {
		return (
			<div className="mt-8 flex flex-col items-center gap-4 rounded-xl border border-dashed border-border p-10 text-center">
				<Stamp size={40} />
				<p className="text-sm text-muted-foreground">
					No links yet. Send your first one from the{" "}
					<a href="/" className="text-[color:var(--ring)] hover:opacity-80">
						front desk
					</a>
					.
				</p>
			</div>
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
				{(links ?? []).map((link) => (
					<LinkRow
						key={link.slug}
						link={link}
						created={prepend?.slug === link.slug}
						confirming={confirming === link.slug}
						deleting={deleting}
						setConfirming={setConfirming}
						confirmDelete={confirmDelete}
					/>
				))}
			</ul>
			{cursor !== undefined && (
				<div className="mt-4 flex justify-center">
					<Button
						type="button"
						onClick={loadMore}
						disabled={busy}
						variant="outline"
						className="rounded-lg px-4 py-2 text-sm font-medium transition"
					>
						{busy ? "Loading…" : "Load more"}
					</Button>
				</div>
			)}
		</div>
	);
}

const LinkRow = memo(function LinkRow({
	link,
	created,
	confirming,
	deleting,
	setConfirming,
	confirmDelete
}: {
	link: LinkSummary;
	created: boolean;
	confirming: boolean;
	deleting: boolean;
	setConfirming: (slug: string | null) => void;
	confirmDelete: (slug: string) => Promise<void>;
}) {
	const [copied, setCopied] = useState<boolean | null>(null);

	async function copyShortUrl() {
		const ok = await copyText(link.short_url);
		setCopied(ok);
		if (ok) setTimeout(() => setCopied(null), 1500);
	}

	return (
		<li className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between">
			<div className="min-w-0">
				<div className="flex flex-wrap items-center gap-2">
					<Button
						type="button"
						onClick={copyShortUrl}
						disabled={link.publication_pending}
						title={link.publication_pending ? "Publication pending" : "Copy short link"}
						variant="ghost"
						className="font-mono text-sm font-medium text-foreground transition hover:text-[color:var(--ring)]"
					>
						{link.short_url.replace(/^https?:\/\//, "")}
					</Button>
					{link.publication_pending ? (
						<span className="text-xs text-muted-foreground">Publication pending</span>
					) : created && copied === null && (
						<span className="text-xs text-muted-foreground" role="status">Created</span>
					)}
					{copied === false && (
						<span role="alert" className="text-sm text-destructive">
							Couldn’t copy automatically. Select the link and copy it instead.{" "}
							<code className="select-all">{link.short_url}</code>
						</span>
					)}
					{copied && (
						<span className="text-xs text-muted-foreground">Copied</span>
					)}
					{link.external_ref !== undefined && (
						<Badge className="rounded-md bg-secondary px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
							{link.external_ref}
						</Badge>
					)}
				</div>
				<p
					title={link.url}
					className="mt-1 max-w-md truncate text-sm text-muted-foreground"
				>
					{link.url}
				</p>
			</div>
			<div className="flex shrink-0 items-center gap-4 text-sm">
				<span className="text-muted-foreground tabular-nums">
					{link.clicks} {link.clicks === 1 ? "click" : "clicks"}
				</span>
				<span className="text-muted-foreground">
					{new Date(link.created_at).toLocaleDateString()}
				</span>
				{confirming ? (
					<span className="flex items-center gap-2">
						<Button
							type="button"
							onClick={() => confirmDelete(link.slug)}
							disabled={deleting}
							variant="destructive"
							className="rounded-md px-2.5 py-1 text-xs font-medium"
						>
							{deleting ? "Deleting…" : "Confirm"}
						</Button>
						<Button
							type="button"
							onClick={() => setConfirming(null)}
							disabled={deleting}
							variant="ghost"
							className="text-xs text-muted-foreground transition hover:text-foreground"
						>
							Cancel
						</Button>
					</span>
				) : (
					<Button
						type="button"
						onClick={() => setConfirming(link.slug)}
						disabled={deleting}
						variant="ghost"
						className="text-xs text-muted-foreground transition hover:text-destructive"
					>
						Delete
					</Button>
				)}
			</div>
		</li>
	);
});
