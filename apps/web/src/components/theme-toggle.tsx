import { Moon, Sun } from "lucide-react";

/**
 * Sun/moon toggle (spec §9, §11). Plain markup: the inline theme script in
 * root.tsx handles the click through `data-theme-toggle`, and CSS shows the icon
 * for the current theme, so it works on pages that ship no React.
 *
 * `variant="chrome"` (default) is the bordered icon button used in the app
 * chrome (site header, dashboard). `variant="bare"` is a borderless, ink-tinted
 * icon that sits inline with the landing nav's small text links.
 */
export function ThemeToggle({
	variant = "chrome"
}: {
	variant?: "chrome" | "bare";
}) {
	const className =
		variant === "bare"
			? "inline-flex h-7 w-7 items-center justify-center rounded-[8px] text-foreground/75 transition hover:bg-foreground/[0.06] hover:text-foreground"
			: "inline-flex h-9 w-9 items-center justify-center rounded-[10px] border border-border text-foreground transition hover:bg-secondary";
	const iconSize = variant === "bare" ? "h-[18px] w-[18px]" : "h-4 w-4";

	return (
		<button
			type="button"
			data-theme-toggle=""
			aria-label="Toggle dark mode"
			className={className}
		>
			<Sun className={`${iconSize} hidden dark:block`} aria-hidden="true" />
			<Moon className={`${iconSize} dark:hidden`} aria-hidden="true" />
		</button>
	);
}
