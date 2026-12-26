import { encode, QrCodeDataType, type QrCodeGenerateResult } from "uqr";

// Level M keeps standard URLs at version 2. Boost correction when space permits.
const ECC = "M" as const;

// Leave a four-module quiet zone around the symbol.
export const QR_BORDER = 4;

// Longer custom slugs can still increase the version.
const MIN_VERSION = 2;

/**
 * How many modules the badge clears off the bottom-right corner, per axis.
 * A 4x4 corner never reaches the bottom-right alignment pattern: its centre
 * sits at size-7, so it ends at size-5 on every version.
 */
export const CORNER_CLEAR = 4;

/**
 * How far the paper square stays inside the cleared corner, per in-symbol
 * side. It has to be strictly positive: the cleared box must fully contain
 * the square, or the badge edge slices through modules it only half covers.
 */
export const BADGE_INSET = 0.6;

// Keep printed and downloaded symbols dark on light in both themes.
export const QR_PALETTE = {
	paper: "#ffffff",
	gradientFrom: "#4f39fa",
	gradientTo: "#b13094",
	ink: "#2b2547",
	blush: "#da62c4"
} as const;

export interface LabelBox {
	/** Module column/row the cleared corner starts at, and how many it spans. */
	start: number;
	span: number;
}

/** The cleared square in the symbol's bottom-right corner, module-aligned. */
export function cornerBox(size: number): LabelBox {
	return { start: size - CORNER_CLEAR, span: CORNER_CLEAR };
}

/**
 * The paper square itself, in module units from the symbol's top-left. It is
 * centred on the bottom-right corner point: half sits over cleared modules
 * (strictly inside them, by BADGE_INSET), half hangs out into the quiet zone.
 */
export function badgeSquare(size: number): { offset: number; size: number } {
	const reach = CORNER_CLEAR - BADGE_INSET;
	return { offset: size - reach, size: reach * 2 };
}

export function isUnderLabel(box: LabelBox, x: number, y: number): boolean {
	return (
		x >= box.start &&
		x < box.start + box.span &&
		y >= box.start &&
		y < box.start + box.span
	);
}

// Draw every module with two semicircles in one gradient-filled path.
function dotsPath(dots: QrStamp["dots"]): string {
	return dots
		.map(({ x, y }) => {
			const cy = QR_BORDER + y + 0.5;
			return `M${QR_BORDER + x} ${cy}a.5 .5 0 1 0 1 0a.5 .5 0 1 0 -1 0`;
		})
		.join("");
}

export interface QrStamp {
	code: QrCodeGenerateResult;
	/** Symbol width in modules, quiet zone excluded. */
	size: number;
	label: LabelBox;
	/** Finder-pattern top-left corners, in module coordinates. */
	finders: Array<{ x: number; y: number }>;
	/** Every dark module that isn't part of a finder or hidden by the badge. */
	dots: Array<{ x: number; y: number }>;
	/** `dots` as a single SVG path, quiet zone offset baked in. */
	path: string;
}

export function buildQrStamp(text: string): QrStamp {
	const code = encode(text, {
		ecc: ECC,
		border: 0,
		minVersion: MIN_VERSION,
		boostEcc: true
	});
	const size = code.size;
	const label = cornerBox(size);
	const finders = [
		{ x: 0, y: 0 },
		{ x: size - 7, y: 0 },
		{ x: 0, y: size - 7 }
	];

	const dots: Array<{ x: number; y: number }> = [];
	for (let y = 0; y < size; y += 1) {
		for (let x = 0; x < size; x += 1) {
			if (!code.data[y]?.[x]) continue;
			if (code.types[y]?.[x] === QrCodeDataType.Position) continue;
			if (isUnderLabel(label, x, y)) continue;
			dots.push({ x, y });
		}
	}

	return { code, size, label, finders, dots, path: dotsPath(dots) };
}
