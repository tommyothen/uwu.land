import type { CSSProperties } from "react";

export function RubberStamp({
	lines,
	tone = "red",
	rotate = -6,
	pressFrom = 1.4,
	className = ""
}: {
	lines: string[];
	tone?: "red" | "ink";
	rotate?: number;
	pressFrom?: number;
	className?: string;
}) {
	const color = tone === "red" ? "var(--destructive)" : "var(--foreground)";
	const style = {
		"--stamp-rot": `${rotate}deg`,
		"--press-from": `${pressFrom}`,
		color,
		borderColor: color
	} as CSSProperties;
	return (
		<span
			aria-hidden="true"
			className={`rubber-stamp ${className}`.trim()}
			style={style}
		>
			{lines.map((line) => (
				<span key={line} className="rubber-stamp-line">
					{line}
				</span>
			))}
		</span>
	);
}
